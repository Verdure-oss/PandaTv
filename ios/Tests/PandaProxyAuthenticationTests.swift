import Foundation
import Network
import XCTest
#if PANDA_CORE_TESTS
import Security

enum PandaFixtureTrust {
  static func evaluate(_ space: URLProtectionSpace) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    // Preserve URLSession's SSL policy, including the original hostname.
    let bundle = Bundle(for: PandaProxyAuthenticationTests.self)
    guard let trust = space.serverTrust,
          let url = bundle.url(forResource: "https-fixture-ca", withExtension: "der"),
          let data = try? Data(contentsOf: url),
          let anchor = SecCertificateCreateWithData(nil, data as CFData),
          SecTrustSetAnchorCertificates(trust, [anchor] as CFArray) == errSecSuccess,
          SecTrustEvaluateWithError(trust, nil) else {
      return (.cancelAuthenticationChallenge, nil)
    }
    return (.useCredential, URLCredential(trust: trust))
  }
}
#endif
#if os(iOS)
import UIKit
import WebKit
@testable import Panda
#endif

final class PandaProxyAuthenticationTests: XCTestCase {
  func testCredentialsStayScopedToTheRunningInternalProxy() throws {
    let proxy = PublicRouteProxy()
    try proxy.start()
    defer { proxy.stop() }
    let space = URLProtectionSpace(proxyHost: "127.0.0.1", port: Int(proxy.port),
      type: NSURLProtectionSpaceHTTPProxy, realm: "Panda public routes", authenticationMethod: NSURLAuthenticationMethodHTTPBasic)
    let (disposition, credential) = proxy.authenticationResponse(challenge(space))
    XCTAssertEqual(disposition, .useCredential)
    XCTAssertEqual(credential?.user, "panda")
    XCTAssertFalse(credential?.password?.isEmpty ?? true)

    let defaultMethod = URLProtectionSpace(proxyHost: "127.0.0.1", port: Int(proxy.port),
      type: NSURLProtectionSpaceHTTPProxy, realm: "Panda public routes", authenticationMethod: NSURLAuthenticationMethodDefault)
    XCTAssertEqual(proxy.authenticationResponse(challenge(defaultMethod)).0, .useCredential)

    XCTAssertEqual(proxy.authenticationResponse(challenge(space, failures: 1)).0, .cancelAuthenticationChallenge)
    let other = URLProtectionSpace(proxyHost: "proxy.example.org", port: Int(proxy.port),
      type: NSURLProtectionSpaceHTTPProxy, realm: "Other", authenticationMethod: NSURLAuthenticationMethodHTTPBasic)
    let rejected = proxy.authenticationResponse(challenge(other))
    XCTAssertEqual(rejected.0, .cancelAuthenticationChallenge)
    XCTAssertNil(rejected.1)
    let wrongPort = URLProtectionSpace(proxyHost: "127.0.0.1", port: 1,
      type: NSURLProtectionSpaceHTTPProxy, realm: "Other", authenticationMethod: NSURLAuthenticationMethodHTTPBasic)
    XCTAssertEqual(proxy.authenticationResponse(challenge(wrongPort)).0, .cancelAuthenticationChallenge)

    proxy.stop()
    XCTAssertEqual(proxy.authenticationResponse(challenge(space)).0, .cancelAuthenticationChallenge)
  }

  func testServerTrustKeepsNormalTLSHandling() throws {
    let proxy = PublicRouteProxy()
    let space = URLProtectionSpace(host: "example.com", port: 443, protocol: "https", realm: nil,
      authenticationMethod: NSURLAuthenticationMethodServerTrust)
    let result = proxy.authenticationResponse(challenge(space))
    XCTAssertEqual(result.0, .performDefaultHandling)
    XCTAssertNil(result.1)
  }

  func testUnauthorizedProxyRequestReceives403WithoutProxyAuthenticateHeader() async throws {
    let proxy = PublicRouteProxy()
    try proxy.start()
    defer { proxy.stop() }

    let rawResponse = try await sendRawProxyRequest(
      port: proxy.port,
      payload: "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"
    )
    XCTAssertTrue(rawResponse.hasPrefix("HTTP/1.1 403 "), "Unexpected proxy rejection: \(rawResponse)")
    XCTAssertFalse(rawResponse.lowercased().contains("proxy-authenticate"))
    XCTAssertFalse(rawResponse.contains(" 407 "))

    let socksReply = try await sendRawProxyBytes(port: proxy.port, payload: Data([0x05, 0x01, 0x00]))
    XCTAssertEqual(Array(socksReply), [0x05, 0xFF], "SOCKS5 without username/password auth must be rejected")
  }

  private func httpsFixture() throws -> (url: URL, body: String, proxy: PublicRouteProxy) {
    let metadataURL = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "https-fixture", withExtension: "json"),
      "Run ios/ci/test.sh to prepare the trusted local HTTPS fixture")
    let metadata = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: metadataURL)) as? [String: Any])
    let portNumber = try XCTUnwrap(metadata["port"] as? Int)
    let fixturePort = try XCTUnwrap(NWEndpoint.Port(rawValue: try XCTUnwrap(UInt16(exactly: portNumber))))
    let fixtureURL = try XCTUnwrap(URL(string: try XCTUnwrap(metadata["url"] as? String)))
    let body = try XCTUnwrap(metadata["body"] as? String)
    let publicAddress = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("8.8.8.8")))
    let proxy = PublicRouteProxy(resolver: { _ in [publicAddress] }, connector: { _, _ in
      NWConnection(host: .ipv4(.loopback), port: fixturePort, using: .tcp)
    })
    return (fixtureURL, body, proxy)
  }

  // Exercise the real CONNECT/TLS path, including URLSession's session delegate.
  func testHTTPSConnectAuthenticatesWithoutAPerTaskDelegate() async throws {
    let (fixtureURL, body, proxy) = try httpsFixture()
    let fixtureHost = try XCTUnwrap(fixtureURL.host)
    try proxy.start()
    defer { proxy.stop() }
    let httpsRequest = URLRequest(url: fixtureURL)

    // Modern iOS 17+ / macOS 14+ path authenticates via SOCKS5 username/password without HTTP 407.
    do {
      let session = proxy.makeSession(resourceTimeout: 20, preferLegacyProxyDictionary: false)
      defer { session.invalidateAndCancel() }
      let (data, response) = try await session.data(for: httpsRequest)
      XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
      XCTAssertEqual(String(data: data, encoding: .utf8), body)
      let (bytes, scopedResponse) = try await proxy.response(httpsRequest, session: session, followRedirects: false)
      defer { bytes.task.cancel() }
      XCTAssertEqual(scopedResponse.statusCode, 200)
    }

    // Legacy iOS 15-16 path uses scoped target leases without ever sending 407.
    do {
      let legacySession = proxy.makeSession(resourceTimeout: 20, preferLegacyProxyDictionary: true)
      defer { legacySession.invalidateAndCancel() }
      let (bytes, scopedResponse) = try await proxy.response(httpsRequest, session: legacySession, followRedirects: true)
      defer { bytes.task.cancel() }
      XCTAssertEqual(scopedResponse.statusCode, 200)
      // Once response() returns, the lease is released and raw unauthenticated CONNECT is rejected with 403.
      let afterLease = try await sendRawProxyRequest(
        port: proxy.port,
        payload: "CONNECT \(fixtureHost):443 HTTP/1.1\r\nHost: \(fixtureHost):443\r\n\r\n"
      )
      XCTAssertTrue(afterLease.hasPrefix("HTTP/1.1 403 "), "Lease was not released: \(afterLease)")
    }
  }

#if os(iOS)
  @MainActor
  func testTeardownProxyDelegateCancelsLateProxyChallenges() {
    guard #available(iOS 17.0, *) else { return }
    let webView = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
    let proxySpace = URLProtectionSpace(proxyHost: "127.0.0.1", port: 50807,
      type: NSURLProtectionSpaceHTTPProxy, realm: "Panda public routes", authenticationMethod: NSURLAuthenticationMethodHTTPBasic)
    var proxyDisposition: URLSession.AuthChallengeDisposition?
    TeardownProxyAuthDelegate.shared.webView(webView, didReceive: challenge(proxySpace)) { disposition, credential in
      proxyDisposition = disposition
      XCTAssertNil(credential)
    }
    XCTAssertEqual(proxyDisposition, .cancelAuthenticationChallenge)

    let tlsSpace = URLProtectionSpace(host: "example.com", port: 443, protocol: "https", realm: nil,
      authenticationMethod: NSURLAuthenticationMethodServerTrust)
    var tlsDisposition: URLSession.AuthChallengeDisposition?
    TeardownProxyAuthDelegate.shared.webView(webView, didReceive: challenge(tlsSpace)) { disposition, credential in
      tlsDisposition = disposition
      XCTAssertNil(credential)
    }
    XCTAssertEqual(tlsDisposition, .performDefaultHandling)
  }

  @MainActor
  func testWebKitPlaysExtensionlessMP4ThroughThePublicMediaRoute() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("panda-mp4-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let (fixtureURL, _, proxy) = try httpsFixture()
    let server = LocalProxyServer(webRoot: directory, storageRoot: directory.appendingPathComponent("storage"),
      platformName: "ios", appVersion: "test", publicRoutes: proxy)
    try server.start()
    defer { server.stop() }
    let target = Data(fixtureURL.appendingPathComponent("clip").absoluteString.utf8).base64EncodedString()
    let path = "/__panda/seg/\(server.sessionSecret)?u=\(target)&public=1&format=mp4"
    var probe = URLRequest(url: try XCTUnwrap(URL(string: server.origin + path)))
    probe.setValue("bytes=0-16383", forHTTPHeaderField: "Range")
    let (bytes, response) = try await URLSession.shared.data(for: probe)
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 206)
    XCTAssertEqual(response.mimeType, "video/mp4")
    XCTAssertEqual(bytes.dropFirst(4).prefix(4), Data("ftyp".utf8))
    try """
      <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <video muted playsinline preload="auto" crossorigin="anonymous"
        src="\(path.replacingOccurrences(of: "&", with: "&amp;"))"></video>
      """.write(to: directory.appendingPathComponent("fixture.html"), atomically: true, encoding: .utf8)
    let page = try XCTUnwrap(URL(string: server.origin + "/fixture.html"))
    try await assertVideoPlays(page, configuration: WKWebViewConfiguration(), proxy: proxy)
  }

  @MainActor
  func testWebKitDecodesMediaThroughTheAuthenticatedProxy() async throws {
    guard #available(iOS 17.0, *) else { throw XCTSkip("WebKit proxy configuration requires iOS 17") }
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("panda-media-auth-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let clip = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "cast", withExtension: "mp4"))
    try FileManager.default.copyItem(at: clip, to: directory.appendingPathComponent("clip.mp4"))
    try """
      <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <video muted playsinline preload="auto" src="http://media.example.org/clip.mp4"></video>
      """.write(to: directory.appendingPathComponent("fixture.html"), atomically: true, encoding: .utf8)
    let server = LocalProxyServer(webRoot: directory, storageRoot: directory.appendingPathComponent("storage"),
      platformName: "ios", appVersion: "test")
    try server.start()
    defer { server.stop() }
    let port = try XCTUnwrap(NWEndpoint.Port(rawValue: server.port))
    let address = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("8.8.8.8")))
    let proxy = PublicRouteProxy(resolver: { _ in [address] }, connector: { _, _ in
      NWConnection(host: .ipv4(.loopback), port: port, using: .tcp)
    })
    try proxy.start()
    defer { proxy.stop() }
    var proxyConfiguration = try XCTUnwrap(proxy.webKitProxy())
    proxyConfiguration.allowFailover = false
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.websiteDataStore.proxyConfigurations = [proxyConfiguration]
    let page = try XCTUnwrap(URL(string: "http://parser.example.org/fixture.html"))
    try await assertVideoPlays(page, configuration: configuration, proxy: proxy)
  }

  @MainActor
  private func assertVideoPlays(_ page: URL, configuration: WKWebViewConfiguration, proxy: PublicRouteProxy) async throws {
    configuration.allowsInlineMediaPlayback = true
    configuration.mediaTypesRequiringUserActionForPlayback = []
    let view = WKWebView(frame: UIScreen.main.bounds, configuration: configuration)
    let delegate = ProxyMediaNavigationDelegate(proxy)
    view.navigationDelegate = delegate
    let controller = UIViewController()
    controller.view = view
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    let previous = scene?.windows.first(where: { $0.isKeyWindow })
    let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: UIScreen.main.bounds)
    window.rootViewController = controller
    window.makeKeyAndVisible()
    defer { view.stopLoading(); window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible() }
    view.load(URLRequest(url: page))
    let pageDeadline = Date().addingTimeInterval(60)
    var hasVideo = false
    while Date() < pageDeadline {
      hasVideo = (try? await view.evaluateJavaScript("!document.hidden && document.querySelector('video') !== null")) as? Bool ?? false
      if hasVideo || delegate.navigationError != nil { break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    guard hasVideo else {
      XCTFail("Proxy media page did not load: \(delegate.navigationError?.localizedDescription ?? view.url?.absoluteString ?? "no page")")
      return
    }
    // Start playback after the test window is visible. On a cold simulator WebKit
    // can report playing with a fully buffered clip and a stalled clock at zero.
    _ = try await view.evaluateJavaScript("""
      window.startClip = () => {
        const video = document.querySelector('video');
        video.play().catch(error => { window.playError = error.name; });
      };
      window.startClip();
      """)
    let decodeDeadline = Date().addingTimeInterval(25)
    var decoded = false
    while Date() < decodeDeadline {
      decoded = (try? await view.evaluateJavaScript("""
        (() => {
          const video = document.querySelector('video');
          if (!video || video.error || video.readyState < 2) return false;
          if (video.currentTime > 0 && video.videoWidth > 0) return true;
          window.bufferedAt ??= performance.now();
          if (!window.restarted && performance.now() - window.bufferedAt > 3000) {
            window.restarted = true;
            video.pause();
            window.startClip();
          }
          return false;
        })()
        """)) as? Bool ?? false
      if decoded { break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    if !decoded {
      let state = (try? await view.evaluateJavaScript("""
        (() => {
          const video = document.querySelector('video');
          return JSON.stringify({
            href: location.href,
            readyState: video?.readyState ?? null,
            networkState: video?.networkState ?? null,
            currentTime: video?.currentTime ?? null,
            paused: video?.paused ?? null,
            visibility: document.visibilityState,
            playError: window.playError,
            restarted: window.restarted,
            error: video?.error?.code ?? null
          });
        })()
        """)) as? String ?? "unavailable"
      XCTFail("Media must decode through the proxy (state=\(state))")
    }
    XCTAssertEqual(delegate.proxyChallengeCount, 0, "Preemptive WebKit proxy must never trigger a 407 auth challenge")
    withExtendedLifetime(delegate) {}
  }

  @MainActor
  func testWebKitSnifferAuthenticatesPreemptivelyAndNeverChallengesWithoutCredentials() async throws {
    guard #available(iOS 17.0, *) else { throw XCTSkip("WebKit proxy configuration requires iOS 17") }
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("panda-auth-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try """
      <!doctype html><video preload="none" src="http://media.example.org/clip.mp4"></video>
      """.write(to: directory.appendingPathComponent("fixture.html"), atomically: true, encoding: .utf8)
    let server = LocalProxyServer(webRoot: directory, storageRoot: directory.appendingPathComponent("storage"),
      platformName: "ios", appVersion: "test")
    try server.start()
    defer { server.stop() }
    let port = try XCTUnwrap(NWEndpoint.Port(rawValue: server.port))
    let publicAddress = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("8.8.8.8")))
    let proxy = PublicRouteProxy(resolver: { _ in [publicAddress] }, connector: { _, _ in
      NWConnection(host: .ipv4(.loopback), port: port, using: .tcp)
    })
    try proxy.start()
    defer { proxy.stop() }
    var authenticatedChallenges = 0
    let authenticatedProxy = try XCTUnwrap(proxy.webKitProxy())
    let result = await TvBoxPageSniffer.sniff(try XCTUnwrap(URL(string: "http://parser.example.org/fixture.html")),
      headers: [:], proxy: authenticatedProxy, authenticate: { challenge in
        if challenge.protectionSpace.isProxy() { authenticatedChallenges += 1 }
        return proxy.authenticationResponse(challenge)
      }, timeout: 30)
    let jsonText = try XCTUnwrap(result)
    let media = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(jsonText.utf8)) as? [String: Any])
    XCTAssertEqual(media["url"] as? String, "http://media.example.org/clip.mp4")
    XCTAssertEqual(authenticatedChallenges, 0, "Preemptive sniffer proxy must not emit a 407 challenge")

    var unauthenticatedChallenges = 0
    var unauthenticatedProxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: .ipv4(.loopback),
      port: try XCTUnwrap(NWEndpoint.Port(rawValue: proxy.port))))
    unauthenticatedProxy.allowFailover = false
    let rejected = await TvBoxPageSniffer.sniff(try XCTUnwrap(URL(string: "http://parser.example.org/fixture.html")),
      headers: [:], proxy: unauthenticatedProxy, authenticate: { challenge in
        if challenge.protectionSpace.isProxy() { unauthenticatedChallenges += 1 }
        return proxy.authenticationResponse(challenge)
      })
    XCTAssertNil(rejected, "Unauthenticated WebKit proxy requests must be rejected")
    XCTAssertEqual(unauthenticatedChallenges, 0, "Rejected WebKit proxy requests must not emit a 407 challenge")
  }
#endif

  private func challenge(_ space: URLProtectionSpace, failures: Int = 0) -> URLAuthenticationChallenge {
    URLAuthenticationChallenge(protectionSpace: space, proposedCredential: nil, previousFailureCount: failures,
      failureResponse: nil, error: nil, sender: IgnoringChallengeSender())
  }

  private func sendRawProxyRequest(port: UInt16, payload: String) async throws -> String {
    let data = try await sendRawProxyBytes(port: port, payload: Data(payload.utf8))
    return String(data: data, encoding: .utf8) ?? ""
  }

  private func sendRawProxyBytes(port: UInt16, payload: Data) async throws -> Data {
    let endpointPort = try XCTUnwrap(NWEndpoint.Port(rawValue: port))
    let connection = NWConnection(host: .ipv4(.loopback), port: endpointPort, using: .tcp)
    let queue = DispatchQueue(label: "app.panda.ios.proxy-auth-test")
    return try await withCheckedThrowingContinuation { continuation in
      var resumed = false
      func finish(_ result: Result<Data, Error>) {
        guard !resumed else { return }
        resumed = true
        connection.stateUpdateHandler = nil
        connection.cancel()
        continuation.resume(with: result)
      }
      connection.stateUpdateHandler = { state in
        switch state {
        case .ready:
          connection.send(content: payload, completion: .contentProcessed { error in
            if let error { finish(.failure(error)); return }
            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, error in
              if let error { finish(.failure(error)); return }
              finish(.success(data ?? Data()))
            }
          })
        case .failed(let error):
          finish(.failure(error))
        default:
          break
        }
      }
      connection.start(queue: queue)
      queue.asyncAfter(deadline: .now() + 5) {
        finish(.failure(URLError(.timedOut)))
      }
    }
  }
}

private final class IgnoringChallengeSender: NSObject, URLAuthenticationChallengeSender {
  func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
  func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
  func cancel(_ challenge: URLAuthenticationChallenge) {}
  func performDefaultHandling(for challenge: URLAuthenticationChallenge) {}
  func rejectProtectionSpaceAndContinue(with challenge: URLAuthenticationChallenge) {}
}

#if os(iOS)
private final class ProxyMediaNavigationDelegate: NSObject, WKNavigationDelegate {
  private let proxy: PublicRouteProxy
  private(set) var proxyChallengeCount = 0
  private(set) var navigationError: Error?
  init(_ proxy: PublicRouteProxy) { self.proxy = proxy }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    navigationError = error
  }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    navigationError = error
  }
  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
               completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    if challenge.protectionSpace.isProxy() { proxyChallengeCount += 1 }
    let response = proxy.authenticationResponse(challenge)
    completionHandler(response.0, response.1)
  }
}
#endif
