import Darwin
import Foundation
import Network

// URLSession keeps the original hostname for TLS. Its HTTP/CONNECT proxy connects
// only to the literal addresses from the DNS answer that passed the public policy.
final class PublicRouteProxy {
  typealias Resolver = (String) throws -> [NWEndpoint.Host]
  typealias Connector = (NWEndpoint.Host, NWEndpoint.Port) -> NWConnection

  private let password = LocalProxyServer.generateSecret()
  private let resolver: Resolver
  private let connector: Connector
  private let queue = DispatchQueue(label: "app.panda.ios.public-proxy", qos: .userInitiated)
  private let relayQueues: [DispatchQueue] = (0..<4).map {
    DispatchQueue(label: "app.panda.ios.public-relay.\($0)", qos: .userInitiated)
  }
  private var nextRelayQueue = 0
  private let lock = NSLock()
  private var listener: NWListener?
  private var relays: [ObjectIdentifier: PublicRouteRelay] = [:]
  private var closed = true
  private var failedAfterStart = false
  private var lastPort: UInt16 = 0
  private var legacyLeaseEnabled = false
  private var activeTargets: [String: Int] = [:]
  private(set) var port: UInt16 = 0

  init(
    resolver: @escaping Resolver = PublicRouteProxy.resolveHost,
    connector: @escaping Connector = { NWConnection(host: $0, port: $1, using: .tcp) }
  ) {
    self.resolver = resolver
    self.connector = connector
  }

  deinit { stop() }

  func start() throws {
    try start(preferredPort: nil)
  }

  private func start(preferredPort: UInt16?) throws {
    lock.lock()
    let alreadyRunning = listener != nil && !failedAfterStart && port != 0
    lock.unlock()
    if alreadyRunning { return }

    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    let bindPort: NWEndpoint.Port = preferredPort.flatMap { NWEndpoint.Port(rawValue: $0) } ?? .any
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: bindPort)
    let listener = try NWListener(using: parameters)
    let ready = DispatchSemaphore(value: 0)
    let startupLock = NSLock()
    var startupSignaled = false
    var startError: Error?
    listener.stateUpdateHandler = { [weak self, weak listener] state in
      switch state {
      case .ready:
        let actualPort = listener?.port?.rawValue ?? 0
        if let self {
          self.lock.lock()
          if self.listener === listener {
            self.port = actualPort
            if actualPort != 0 { self.lastPort = actualPort }
            self.failedAfterStart = false
          }
          self.lock.unlock()
        }
        startupLock.lock()
        let shouldSignal = !startupSignaled
        startupSignaled = true
        startupLock.unlock()
        if shouldSignal { ready.signal() }
      case .failed(let error):
        startupLock.lock()
        let duringStartup = !startupSignaled
        if duringStartup {
          startupSignaled = true
          startError = error
        }
        startupLock.unlock()
        if duringStartup {
          ready.signal()
        } else if let self {
          self.lock.lock()
          let active = self.listener === listener
          if active {
            self.failedAfterStart = true
            self.listener = nil
            self.port = 0
          }
          self.lock.unlock()
          if active {
            listener?.stateUpdateHandler = nil
            listener?.newConnectionHandler = nil
            listener?.cancel()
          }
        }
      case .cancelled:
        startupLock.lock()
        let duringStartup = !startupSignaled
        if duringStartup {
          startupSignaled = true
          startError = URLError(.cancelled)
        }
        startupLock.unlock()
        if duringStartup {
          ready.signal()
        } else if let self {
          self.lock.lock()
          if self.listener === listener {
            self.listener = nil
            self.port = 0
          }
          self.lock.unlock()
        }
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { connection.cancel(); return }
      self.accept(connection)
    }
    lock.lock()
    closed = false
    failedAfterStart = false
    self.listener = listener
    lock.unlock()
    listener.start(queue: queue)
    let waitResult = ready.wait(timeout: .now() + 15)
    startupLock.lock()
    let err = startError
    startupLock.unlock()
    lock.lock()
    let boundPort = port
    lock.unlock()
    guard waitResult == .success, err == nil, boundPort != 0 else {
      stop()
      throw err ?? URLError(.cannotConnectToHost)
    }
  }

  /// Ensures the loopback public-route proxy listener is healthy (e.g. after iOS background suspension).
  /// Returns `true` if the listening port changed and callers should rebuild URLSessions.
  @discardableResult
  func ensureRunning() throws -> Bool {
    lock.lock()
    let healthy = !closed && !failedAfterStart && listener != nil && port != 0
    let previousPort = lastPort
    lock.unlock()
    if healthy { return false }

    stop()
    if previousPort != 0 {
      do {
        try start(preferredPort: previousPort)
        return false
      } catch {
        stop()
      }
    }
    try start(preferredPort: nil)
    lock.lock()
    let changed = port != previousPort
    lock.unlock()
    return changed
  }

  func stop() {
    lock.lock()
    closed = true
    failedAfterStart = false
    let listener = self.listener
    self.listener = nil
    port = 0
    let remaining = Array(relays.values)
    relays.removeAll()
    legacyLeaseEnabled = false
    activeTargets.removeAll()
    lock.unlock()
    listener?.stateUpdateHandler = nil
    listener?.newConnectionHandler = nil
    listener?.cancel()
    remaining.forEach { $0.cancel() }
  }

  func makeSession(resourceTimeout: TimeInterval, preferLegacyProxyDictionary: Bool = false) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    if #available(iOS 17.0, macOS 14.0, *), !preferLegacyProxyDictionary, let proxy = networkProxyConfiguration() {
      config.proxyConfigurations = [proxy]
    } else {
      lock.lock()
      legacyLeaseEnabled = true
      lock.unlock()
      config.connectionProxyDictionary = [
        "HTTPEnable": 1, "HTTPProxy": "127.0.0.1", "HTTPPort": Int(port),
        "HTTPSEnable": 1, "HTTPSProxy": "127.0.0.1", "HTTPSPort": Int(port),
        "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0,
        "ExceptionsList": [String](), "ExcludeSimpleHostnames": 0,
      ]
    }
    config.timeoutIntervalForResource = resourceTimeout
    config.httpAdditionalHeaders = ["Accept-Encoding": "identity"]
    let delegate = PublicRouteTaskDelegate(password: password, port: port, followRedirects: true)
    return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
  }

  func authenticationResponse(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    PublicProxyAuthentication(password: password, port: port).response(challenge)
  }

  @available(iOS 17.0, macOS 14.0, *)
  private func networkProxyConfiguration() -> ProxyConfiguration? {
    guard let endpointPort = NWEndpoint.Port(rawValue: port), port != 0 else { return nil }
    var configuration = ProxyConfiguration(socksv5Proxy: .hostPort(host: .ipv4(.loopback), port: endpointPort))
    configuration.applyCredential(username: "panda", password: password)
    configuration.allowFailover = false
    return configuration
  }

#if os(iOS)
  @available(iOS 17.0, *)
  func webKitProxy() -> ProxyConfiguration? {
    networkProxyConfiguration()
  }
#endif

  func response(
    _ request: URLRequest, session: URLSession, followRedirects: Bool
  ) async throws -> (URLSession.AsyncBytes, HTTPURLResponse) {
    guard let url = request.url, Self.isAllowedURL(url) else { throw URLError(.badURL) }
    let lease = TargetLease(proxy: self)
    lease.acquire(url: url)
    defer { lease.releaseAll() }
    let delegate = PublicRouteTaskDelegate(password: password, port: port, followRedirects: followRedirects, lease: lease)
    let (bytes, response) = try await session.bytes(for: request, delegate: delegate)
    guard let response = response as? HTTPURLResponse else {
      bytes.task.cancel()
      throw URLError(.badServerResponse)
    }
    return (bytes, response)
  }

  func streamTask(
    _ request: URLRequest,
    session: URLSession,
    followRedirects: Bool,
    onResponse: @escaping (HTTPURLResponse) -> Bool,
    onData: @escaping (Data) -> Void,
    onComplete: @escaping (Error?) -> Void
  ) throws -> URLSessionDataTask {
    guard let url = request.url, Self.isAllowedURL(url) else { throw URLError(.badURL) }
    let lease = TargetLease(proxy: self)
    lease.acquire(url: url)
    let delegate = PublicRouteStreamDelegate(
      password: password,
      port: port,
      followRedirects: followRedirects,
      lease: lease,
      onResponse: onResponse,
      onData: onData,
      onComplete: onComplete
    )
    let task = session.dataTask(with: request)
    task.delegate = delegate
    return task
  }

  fileprivate static func targetKey(host: String, port: UInt16) -> String {
    let normalized = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
    return "\(normalized):\(port)"
  }

  fileprivate func acquireTarget(_ key: String) {
    lock.lock()
    if !closed { activeTargets[key, default: 0] += 1 }
    lock.unlock()
  }

  fileprivate func releaseTarget(_ key: String) {
    lock.lock()
    if let count = activeTargets[key] {
      if count <= 1 { activeTargets.removeValue(forKey: key) } else { activeTargets[key] = count - 1 }
    }
    lock.unlock()
  }

  private func isLegacyTargetAuthorized(host: String, port: UInt16) -> Bool {
    let key = Self.targetKey(host: host, port: port)
    lock.lock()
    let allowed = !closed && legacyLeaseEnabled && (activeTargets[key] ?? 0) > 0
    lock.unlock()
    return allowed
  }

  private func accept(_ connection: NWConnection) {
    let key = ObjectIdentifier(connection)
    lock.lock()
    guard !closed, relays.count < 64 else { lock.unlock(); connection.cancel(); return }
    let relayQueue = relayQueues[nextRelayQueue % relayQueues.count]
    nextRelayQueue = (nextRelayQueue + 1) % relayQueues.count
    let relay = PublicRouteRelay(
      connection: connection, queue: relayQueue, password: password, resolver: resolver, connector: connector,
      isLegacyTargetAuthorized: { [weak self] host, port in
        self?.isLegacyTargetAuthorized(host: host, port: port) ?? false
      }
    ) { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.relays[key] = nil
      self.lock.unlock()
    }
    relays[key] = relay
    lock.unlock()
    relay.start()
  }

  static func isAllowedURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
          let host = url.host, url.user == nil, url.password == nil,
          url.fragment == nil, url.absoluteString.utf8.count <= 4096,
          url.port == nil || (1...65535).contains(url.port!) else { return false }
    return allowedHost(host)
  }

  static func sameOrigin(_ first: URL, _ second: URL) -> Bool {
    let scheme = first.scheme?.lowercased()
    let defaultPort = scheme == "https" ? 443 : 80
    return scheme == second.scheme?.lowercased() && first.host?.lowercased() == second.host?.lowercased() &&
      (first.port ?? defaultPort) == (second.port ?? defaultPort)
  }

  fileprivate static func isHostname(_ rawHost: String) -> Bool {
    let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
    return IPv4Address(host) == nil && IPv6Address(host) == nil
  }

  fileprivate static func allowedHost(_ raw: String) -> Bool {
    let host = raw.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
    let local = ["localhost", "local", "internal", "home", "lan", "test", "invalid", "onion"]
    guard !host.isEmpty, !host.contains("%"), (host.contains(".") || host.contains(":")),
          !local.contains(where: { host == $0 || host.hasSuffix("." + $0) }) else { return false }
    if let address = IPv4Address(host) { return isPublic(.ipv4(address)) }
    if let address = IPv6Address(host) { return isPublic(.ipv6(address)) }
    return !host.contains(":") && host.utf8.allSatisfy {
      (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46
    }
  }

  static func validatedAddresses(_ addresses: [NWEndpoint.Host], allowFakeIp: Bool = false) throws -> [NWEndpoint.Host] {
    guard !addresses.isEmpty, addresses.allSatisfy({ isPublic($0, allowFakeIp: allowFakeIp) }) else { throw URLError(.badURL) }
    var seen = Set<NWEndpoint.Host>()
    return addresses.filter { seen.insert($0).inserted }
  }

  static func resolveHost(_ rawHost: String) throws -> [NWEndpoint.Host] {
    let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
    let allowFakeIp = isHostname(host)
    var hints = addrinfo()
    hints.ai_family = AF_UNSPEC
    hints.ai_socktype = SOCK_STREAM
    var result: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, nil, &hints, &result) == 0, let first = result else { throw URLError(.dnsLookupFailed) }
    defer { freeaddrinfo(first) }
    var addresses: [NWEndpoint.Host] = []
    var current: UnsafeMutablePointer<addrinfo>? = first
    while let record = current {
      guard let socket = record.pointee.ai_addr else { throw URLError(.badURL) }
      switch Int32(socket.pointee.sa_family) {
      case AF_INET:
        var value = UnsafeRawPointer(socket).assumingMemoryBound(to: sockaddr_in.self).pointee.sin_addr
        let data = withUnsafeBytes(of: &value) { Data($0) }
        guard let address = IPv4Address(data) else { throw URLError(.badURL) }
        addresses.append(.ipv4(address))
      case AF_INET6:
        var value = UnsafeRawPointer(socket).assumingMemoryBound(to: sockaddr_in6.self).pointee.sin6_addr
        let data = withUnsafeBytes(of: &value) { Data($0) }
        guard let address = IPv6Address(data) else { throw URLError(.badURL) }
        addresses.append(.ipv6(address))
      default: throw URLError(.badURL)
      }
      current = record.pointee.ai_next
    }
    return try validatedAddresses(addresses, allowFakeIp: allowFakeIp)
  }

  fileprivate static func isPublic(_ host: NWEndpoint.Host, allowFakeIp: Bool = false) -> Bool {
    switch host {
    case .ipv4(let address): return publicIPv4(Array(address.rawValue), allowFakeIp: allowFakeIp)
    case .ipv6(let address):
      let bytes = Array(address.rawValue)
      let isV4Mapped = bytes.prefix(10).allSatisfy({ $0 == 0 }) && bytes[10] == 255 && bytes[11] == 255
      let isNat64 = bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xff && bytes[3] == 0x9b && bytes[4..<12].allSatisfy({ $0 == 0 })
      if isV4Mapped || isNat64 {
        return publicIPv4(Array(bytes[12..<16]), allowFakeIp: allowFakeIp)
      }
      return (0x20...0x3f).contains(bytes[0]) && !(bytes[0] == 0x20 && bytes[1] == 2) &&
        !(bytes[0] == 0x20 && bytes[1] == 1 && ((bytes[2] == 0x0d && bytes[3] == 0xb8) || (bytes[2] == 0 && bytes[3] == 0)))
    default: return false // An unresolved hostname must never reach the connector.
    }
  }

  private static func publicIPv4(_ bytes: [UInt8], allowFakeIp: Bool = false) -> Bool {
    let a = bytes[0], b = bytes[1]
    return (1...223).contains(a) && a != 10 && a != 127 && !(a == 100 && (64...127).contains(b)) &&
      !(a == 169 && b == 254) && !(a == 172 && (16...31).contains(b)) &&
      !(a == 192 && b == 168) && (allowFakeIp || !(a == 198 && (18...19).contains(b)))
  }
}

private struct PublicProxyAuthentication {
  let password: String
  let port: UInt16

  func response(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    let space = challenge.protectionSpace
#if PANDA_CORE_TESTS
    if space.authenticationMethod == NSURLAuthenticationMethodServerTrust && space.host == "panda-ci.example.org" {
      return PandaFixtureTrust.evaluate(space)
    }
#endif
    guard space.isProxy() else { return (.performDefaultHandling, nil) }
    // Internal credentials belong only to this listener; other proxy challenges end the request.
    guard port != 0, ["127.0.0.1", "localhost"].contains(space.host.lowercased()), space.port == Int(port),
          [NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodDefault].contains(space.authenticationMethod),
          challenge.previousFailureCount == 0 else {
      return (.cancelAuthenticationChallenge, nil)
    }
    return (.useCredential, URLCredential(user: "panda", password: password, persistence: .forSession))
  }
}

private final class TargetLease: @unchecked Sendable {
  private weak var proxy: PublicRouteProxy?
  private let lock = NSLock()
  private var keys: [String] = []

  init(proxy: PublicRouteProxy) {
    self.proxy = proxy
  }

  func acquire(url: URL) {
    guard let host = url.host else { return }
    let defaultPort = url.scheme?.lowercased() == "https" ? 443 : 80
    let resolvedPort = UInt16(clamping: url.port ?? defaultPort)
    guard resolvedPort != 0 else { return }
    let key = PublicRouteProxy.targetKey(host: host, port: resolvedPort)
    lock.lock()
    keys.append(key)
    lock.unlock()
    proxy?.acquireTarget(key)
  }

  func releaseAll() {
    lock.lock()
    let owned = keys
    keys.removeAll()
    lock.unlock()
    guard let proxy else { return }
    for key in owned { proxy.releaseTarget(key) }
  }
}

private class PublicRouteTaskDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let authentication: PublicProxyAuthentication
  private let followRedirects: Bool
  fileprivate let lease: TargetLease?
  private var remaining = 5

  init(password: String, port: UInt16, followRedirects: Bool, lease: TargetLease? = nil) {
    self.authentication = PublicProxyAuthentication(password: password, port: port)
    self.followRedirects = followRedirects
    self.lease = lease
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let (disposition, credential) = authentication.response(challenge)
    completionHandler(disposition, credential)
  }

  func urlSession(
    _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let (disposition, credential) = authentication.response(challenge)
    completionHandler(disposition, credential)
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard followRedirects, remaining > 0, let url = request.url, PublicRouteProxy.isAllowedURL(url) else {
      completionHandler(nil)
      return
    }
    remaining -= 1
    var scoped = request
    if response.url.map({ !PublicRouteProxy.sameOrigin($0, url) }) ?? true {
      scoped.setValue(nil, forHTTPHeaderField: "Cookie")
      scoped.setValue(nil, forHTTPHeaderField: "Authorization")
    }
    lease?.acquire(url: url)
    completionHandler(scoped)
  }
}

private final class PublicRouteStreamDelegate: PublicRouteTaskDelegate, URLSessionDataDelegate, @unchecked Sendable {
  private let onResponse: (HTTPURLResponse) -> Bool
  private let onData: (Data) -> Void
  private let onComplete: (Error?) -> Void
  private var completed = false

  init(
    password: String,
    port: UInt16,
    followRedirects: Bool,
    lease: TargetLease,
    onResponse: @escaping (HTTPURLResponse) -> Bool,
    onData: @escaping (Data) -> Void,
    onComplete: @escaping (Error?) -> Void
  ) {
    self.onResponse = onResponse
    self.onData = onData
    self.onComplete = onComplete
    super.init(password: password, port: port, followRedirects: followRedirects, lease: lease)
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    lease?.releaseAll()
    guard let http = response as? HTTPURLResponse else {
      completionHandler(.cancel)
      return
    }
    completionHandler(onResponse(http) ? .allow : .cancel)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard !data.isEmpty else { return }
    onData(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lease?.releaseAll()
    guard !completed else { return }
    completed = true
    onComplete(error)
  }
}

private final class PublicRouteRelay {
  private let client: NWConnection
  private let expectedPassword: String
  private let authorization: String
  private let resolver: PublicRouteProxy.Resolver
  private let connector: PublicRouteProxy.Connector
  private let isLegacyTargetAuthorized: (String, UInt16) -> Bool
  private let onFinish: () -> Void
  private let queue: DispatchQueue
  private var upstream: NWConnection?
  private var finished = false
  private var connected = false
  private var addresses: [NWEndpoint.Host] = []
  private var destinationPort = NWEndpoint.Port(rawValue: 443)!
  private var initial = Data()
  private var tunnel = false
  private var socks5 = false
  private var clientEOF = false
  private var upstreamEOF = false

  init(
    connection: NWConnection, queue: DispatchQueue, password: String, resolver: @escaping PublicRouteProxy.Resolver,
    connector: @escaping PublicRouteProxy.Connector,
    isLegacyTargetAuthorized: @escaping (String, UInt16) -> Bool, onFinish: @escaping () -> Void
  ) {
    client = connection
    self.queue = queue
    expectedPassword = password
    authorization = "Basic " + Data("panda:\(password)".utf8).base64EncodedString()
    self.resolver = resolver
    self.connector = connector
    self.isLegacyTargetAuthorized = isLegacyTargetAuthorized
    self.onFinish = onFinish
  }

  func start() {
    client.stateUpdateHandler = { [weak self] state in
      switch state {
      case .failed, .cancelled: self?.finish()
      default: break
      }
    }
    client.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 10) { [weak self] in
      if let self, !self.connected { self.finish() }
    }
    readInitial()
  }

  func cancel() { queue.async { self.finish() } }

  private func finish() {
    guard !finished else { return }
    finished = true
    client.stateUpdateHandler = nil
    upstream?.stateUpdateHandler = nil
    client.cancel()
    upstream?.cancel()
    onFinish()
  }

  private func reject(_ status: Int) {
    // Never emit 407 / Proxy-Authenticate: iOS CFNetwork surfaces a system Settings password alert for 407.
    let code = status == 407 ? 403 : status
    let response = "HTTP/1.1 \(code) Proxy request rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    sendFinalAndFinish(Data(response.utf8))
  }

  private func sendFinalAndFinish(_ payload: Data) {
    client.send(content: payload, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] error in
      guard let self, !self.finished else { return }
      if error != nil {
        self.finish()
        return
      }
      self.queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.finish() }
      self.client.receive(minimumIncompleteLength: 1, maximumLength: 1) { [weak self] _, _, _, _ in
        self?.finish()
      }
    })
  }

  private func rejectSocks5(_ replyCode: UInt8) {
    sendFinalAndFinish(Data([0x05, replyCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
  }

  private func readInitial() {
    client.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
      guard let self, !self.finished else { return }
      guard error == nil, let data, !data.isEmpty else { self.finish(); return }
      if data.first == 0x05 {
        self.socks5 = true
        self.handleSocks5Greeting(data)
      } else {
        self.processHTTPHeaderChunk(data, complete: complete)
      }
    }
  }

  private func readAtLeast(_ count: Int, buffer: Data, completion: @escaping (Data) -> Void) {
    guard !finished else { return }
    if buffer.count >= count {
      completion(buffer)
      return
    }
    guard buffer.count < 65536 else { finish(); return }
    client.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
      guard let self, !self.finished else { return }
      guard error == nil else { self.finish(); return }
      var next = buffer
      if let data { next.append(data) }
      if next.count >= count {
        completion(next)
      } else if complete || next.count >= 65536 {
        self.finish()
      } else {
        self.readAtLeast(count, buffer: next, completion: completion)
      }
    }
  }

  private func handleSocks5Greeting(_ buffer: Data) {
    readAtLeast(2, buffer: buffer) { [weak self] buf in
      guard let self else { return }
      let header = Array(buf)
      let methodCount = Int(header[1])
      guard header[0] == 0x05, methodCount > 0 else { self.finish(); return }
      self.readAtLeast(2 + methodCount, buffer: buf) { [weak self] full in
        guard let self else { return }
        let bytes = Array(full)
        let methods = bytes[2..<(2 + methodCount)]
        let remainder = Data(bytes[(2 + methodCount)...])
        guard methods.contains(0x02) else {
          self.sendFinalAndFinish(Data([0x05, 0xFF]))
          return
        }
        self.client.send(content: Data([0x05, 0x02]), completion: .contentProcessed { [weak self] error in
          guard let self, !self.finished else { return }
          if error != nil { self.finish() } else { self.handleSocks5Auth(remainder) }
        })
      }
    }
  }

  private func handleSocks5Auth(_ buffer: Data) {
    readAtLeast(2, buffer: buffer) { [weak self] buf in
      guard let self else { return }
      let header = Array(buf)
      guard header[0] == 0x01 else { self.sendFinalAndFinish(Data([0x01, 0x01])); return }
      let userLen = Int(header[1])
      self.readAtLeast(2 + userLen + 1, buffer: buf) { [weak self] withPassLen in
        guard let self else { return }
        let partial = Array(withPassLen)
        let passLen = Int(partial[2 + userLen])
        let total = 3 + userLen + passLen
        self.readAtLeast(total, buffer: withPassLen) { [weak self] full in
          guard let self else { return }
          let bytes = Array(full)
          let user = String(bytes: bytes[2..<(2 + userLen)], encoding: .utf8)
          let pass = String(bytes: bytes[(3 + userLen)..<total], encoding: .utf8)
          let remainder = Data(bytes[total...])
          guard user == "panda", pass == self.expectedPassword else {
            self.sendFinalAndFinish(Data([0x01, 0x01]))
            return
          }
          self.client.send(content: Data([0x01, 0x00]), completion: .contentProcessed { [weak self] error in
            guard let self, !self.finished else { return }
            if error != nil { self.finish() } else { self.handleSocks5Request(remainder) }
          })
        }
      }
    }
  }

  private func handleSocks5Request(_ buffer: Data) {
    readAtLeast(4, buffer: buffer) { [weak self] buf in
      guard let self else { return }
      let header = Array(buf)
      guard header[0] == 0x05, header[2] == 0x00 else { self.finish(); return }
      guard header[1] == 0x01 else { self.rejectSocks5(0x07); return }
      switch header[3] {
      case 0x01:
        self.readAtLeast(10, buffer: buf) { [weak self] full in
          guard let self else { return }
          let bytes = Array(full)
          let portValue = (UInt16(bytes[8]) << 8) | UInt16(bytes[9])
          guard let ip = IPv4Address(Data(bytes[4..<8])),
                PublicRouteProxy.isPublic(.ipv4(ip), allowFakeIp: false),
                let port = NWEndpoint.Port(rawValue: portValue), portValue != 0 else {
            self.rejectSocks5(0x02)
            return
          }
          self.destinationPort = port
          self.initial = Data(bytes[10...])
          self.addresses = [.ipv4(ip)]
          self.connectNext()
        }
      case 0x04:
        self.readAtLeast(22, buffer: buf) { [weak self] full in
          guard let self else { return }
          let bytes = Array(full)
          let portValue = (UInt16(bytes[20]) << 8) | UInt16(bytes[21])
          guard let ip = IPv6Address(Data(bytes[4..<20])),
                PublicRouteProxy.isPublic(.ipv6(ip), allowFakeIp: false),
                let port = NWEndpoint.Port(rawValue: portValue), portValue != 0 else {
            self.rejectSocks5(0x02)
            return
          }
          self.destinationPort = port
          self.initial = Data(bytes[22...])
          self.addresses = [.ipv6(ip)]
          self.connectNext()
        }
      case 0x03:
        self.readAtLeast(5, buffer: buf) { [weak self] withLen in
          guard let self else { return }
          let partial = Array(withLen)
          let hostLen = Int(partial[4])
          let total = 5 + hostLen + 2
          self.readAtLeast(total, buffer: withLen) { [weak self] full in
            guard let self else { return }
            let bytes = Array(full)
            let portValue = (UInt16(bytes[5 + hostLen]) << 8) | UInt16(bytes[6 + hostLen])
            guard hostLen > 0,
                  let host = String(bytes: bytes[5..<(5 + hostLen)], encoding: .utf8),
                  PublicRouteProxy.allowedHost(host),
                  let port = NWEndpoint.Port(rawValue: portValue), portValue != 0 else {
              self.rejectSocks5(0x02)
              return
            }
            self.destinationPort = port
            self.initial = Data(bytes[total...])
            let resolver = self.resolver
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
              let result = Result {
                try PublicRouteProxy.validatedAddresses(resolver(host), allowFakeIp: PublicRouteProxy.isHostname(host))
              }
              self?.queue.async { [weak self] in
                guard let self, !self.finished else { return }
                switch result {
                case .success(let addresses): self.addresses = addresses; self.connectNext()
                case .failure: self.rejectSocks5(0x02)
                }
              }
            }
          }
        }
      default:
        self.rejectSocks5(0x08)
      }
    }
  }

  private func processHTTPHeaderChunk(_ buffer: Data, complete: Bool) {
    if let separator = buffer.range(of: Data("\r\n\r\n".utf8)) {
      guard separator.upperBound <= 16384, let text = String(data: buffer[..<separator.lowerBound], encoding: .utf8) else {
        reject(400); return
      }
      open(text, remainder: Data(buffer[separator.upperBound...]))
    } else if buffer.count >= 16384 || complete {
      reject(400)
    } else {
      readHeader(buffer)
    }
  }

  private func readHeader(_ buffer: Data) {
    client.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
      guard let self, !self.finished else { return }
      guard error == nil else { self.finish(); return }
      var buffer = buffer
      if let data { buffer.append(data) }
      self.processHTTPHeaderChunk(buffer, complete: complete)
    }
  }

  private func open(_ header: String, remainder: Data) {
    let lines = header.components(separatedBy: "\r\n")
    let parts = (lines.first ?? "").split(separator: " ")
    guard parts.count == 3, ["HTTP/1.0", "HTTP/1.1"].contains(String(parts[2])) else { reject(400); return }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { reject(400); return }
      let name = line[..<colon].lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      guard !name.isEmpty, name.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }),
            !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }), headers[name] == nil else { reject(400); return }
      headers[name] = value
    }
    guard headers["transfer-encoding"] == nil, headers["content-length"] == nil || headers["content-length"] == "0" else { reject(400); return }
    let method = String(parts[0])
    tunnel = method == "CONNECT"
    guard tunnel || method == "GET" || method == "HEAD" else { reject(405); return }
    let target = String(parts[1])
    guard let components = URLComponents(string: tunnel ? "https://" + target : target),
          let url = components.url, PublicRouteProxy.isAllowedURL(url), let host = components.host,
          (tunnel ? (components.port != nil && components.percentEncodedPath.isEmpty && components.query == nil) : components.scheme == "http"),
          let port = NWEndpoint.Port(rawValue: UInt16(components.port ?? (tunnel ? 443 : 80))) else { reject(403); return }
    guard headers["proxy-authorization"] == authorization || isLegacyTargetAuthorized(host, port.rawValue) else {
      reject(403); return
    }
    destinationPort = port
    if tunnel { initial = remainder }
    else {
      guard remainder.isEmpty else { reject(400); return }
      let path = components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath
      let query = components.percentEncodedQuery.map { "?" + $0 } ?? ""
      let hostName = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
      let authority = hostName + (components.port.map { ":\($0)" } ?? "")
      var request = "\(method) \(path)\(query) HTTP/1.1\r\nHost: \(authority)\r\nConnection: close\r\n"
      var excluded: Set<String> = ["host", "connection", "proxy-connection", "proxy-authorization", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "content-length"]
      for name in (headers["connection"] ?? "").split(separator: ",") {
        excluded.insert(name.trimmingCharacters(in: .whitespaces).lowercased())
      }
      for (name, value) in headers where !excluded.contains(name) { request += "\(name): \(value)\r\n" }
      initial = Data((request + "\r\n").utf8)
    }
    let resolver = self.resolver
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let result = Result { try PublicRouteProxy.validatedAddresses(resolver(host), allowFakeIp: PublicRouteProxy.isHostname(host)) }
      self?.queue.async { [weak self] in
        guard let self, !self.finished else { return }
        switch result {
        case .success(let addresses): self.addresses = addresses; self.connectNext()
        case .failure: self.reject(403)
        }
      }
    }
  }

  private func connectNext() {
    guard !finished else { return }
    upstream?.stateUpdateHandler = nil
    upstream?.cancel()
    guard !addresses.isEmpty else {
      if socks5 { rejectSocks5(0x05) } else { reject(502) }
      return
    }
    let connection = connector(addresses.removeFirst(), destinationPort)
    upstream = connection
    connection.stateUpdateHandler = { [weak self, weak connection] state in
      guard let self, let connection, !self.finished, self.upstream === connection else { return }
      switch state {
      case .ready:
        self.connected = true
        self.begin(connection)
      case .failed:
        if self.connected { self.finish() } else { self.connectNext() }
      default: break
      }
    }
    connection.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 2) { [weak self, weak connection] in
      guard let self, let connection, !self.finished, !self.connected, self.upstream === connection else { return }
      self.connectNext()
    }
  }

  private func begin(_ connection: NWConnection) {
    if socks5 {
      client.send(content: Data([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]), completion: .contentProcessed { [weak self] error in
        guard let self, !self.finished else { return }
        if error != nil { self.finish() } else { self.sendInitial(connection) }
      })
    } else if tunnel {
      client.send(content: Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8), completion: .contentProcessed { [weak self] error in
        guard let self, !self.finished else { return }
        if error != nil { self.finish() } else { self.sendInitial(connection) }
      })
    } else { sendInitial(connection) }
  }

  private func sendInitial(_ connection: NWConnection) {
    guard !initial.isEmpty else {
      pipe(client, to: connection)
      pipe(connection, to: client)
      return
    }
    let pending = initial
    initial = Data()
    connection.send(content: pending, completion: .contentProcessed { [weak self] error in
      guard let self, !self.finished else { return }
      if error != nil { self.finish(); return }
      self.pipe(self.client, to: connection)
      self.pipe(connection, to: self.client)
    })
  }

  private func pipe(_ source: NWConnection, to destination: NWConnection) {
    source.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
      guard let self, !self.finished else { return }
      let isUpstream = source === self.upstream
      let hasData = !(data?.isEmpty ?? true)
      let reachedEnd = complete || error != nil
      if !hasData && reachedEnd {
        self.handleEOF(fromUpstream: isUpstream, destination: destination, sendFin: error == nil)
        return
      }
      destination.send(content: data, contentContext: reachedEnd ? .finalMessage : .defaultMessage, isComplete: true,
        completion: .contentProcessed { [weak self] sendError in
          guard let self, !self.finished else { return }
          if sendError != nil {
            self.finish()
          } else if reachedEnd {
            self.markEOF(fromUpstream: isUpstream)
          } else {
            self.pipe(source, to: destination)
          }
        })
    }
  }

  private func handleEOF(fromUpstream: Bool, destination: NWConnection, sendFin: Bool) {
    if sendFin {
      destination.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
        self?.markEOF(fromUpstream: fromUpstream)
      })
    } else {
      markEOF(fromUpstream: fromUpstream)
    }
  }

  private func markEOF(fromUpstream: Bool) {
    guard !finished else { return }
    if fromUpstream { upstreamEOF = true } else { clientEOF = true }
    if upstreamEOF && clientEOF {
      finish()
      return
    }
    if fromUpstream {
      queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
        self?.finish()
      }
    }
  }
}
