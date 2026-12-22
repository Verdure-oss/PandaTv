import Compression
import Network
import XCTest
#if os(iOS)
@testable import Panda
#endif

final class PandaShellTests: XCTestCase {
  private let testKey = "panda-unit-key-0123456789"
  private var tempDir: URL!
  private var server: LocalProxyServer!
  private var session: URLSession!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("panda-shell-tests-\(UUID().uuidString)")
    let webDir = tempDir.appendingPathComponent("web")
    let storageDir = tempDir.appendingPathComponent("storage")
    try FileManager.default.createDirectory(at: webDir, withIntermediateDirectories: true)
    try "<!doctype html><title>Panda</title>".write(
      to: webDir.appendingPathComponent("index.html"),
      atomically: true,
      encoding: .utf8
    )
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    session = URLSession(configuration: config)
    server = LocalProxyServer(
      webRoot: webDir,
      storageRoot: storageDir,
      platformName: "ios",
      appVersion: "1.2.1",
      sessionSecret: testKey
    )
    _ = try server.start()
  }

  override func tearDownWithError() throws {
    session?.invalidateAndCancel()
    session = nil
    server?.stop()
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  func testConfigAndStaticServing() throws {
    let configURL = URL(string: "\(server.origin)/__panda/config.json")!
    let (data, resp) = try syncRequest(URLRequest(url: configURL))
    XCTAssertEqual(resp.statusCode, 200)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(json["platform"] as? String, "ios")
    XCTAssertEqual(json["version"] as? String, "1.2.1")
    XCTAssertEqual(json["token"] as? String, testKey)

    let indexURL = URL(string: "\(server.origin)/")!
    let (htmlData, htmlResp) = try syncRequest(URLRequest(url: indexURL))
    XCTAssertEqual(htmlResp.statusCode, 200)
    XCTAssertTrue(String(data: htmlData, encoding: .utf8)?.contains("<title>Panda</title>") == true)
    XCTAssertEqual(LocalProxyServer.mimeType(for: "wasm"), "application/wasm")
  }

  func testPublicRoutesRejectLocalNetworkDestinations() throws {
    let localURL = try XCTUnwrap(URL(string: server.origin + "/index.html"))
    XCTAssertFalse(LocalProxyServer.isPublicRouteURL(localURL))
    var request = URLRequest(url: try XCTUnwrap(URL(string: server.origin + "/__panda/fetch")))
    request.httpMethod = "POST"
    request.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["url": localURL.absoluteString, "publicOnly": true])
    let (_, response) = try syncRequest(request)
    XCTAssertEqual(response.statusCode, 200)
    XCTAssertEqual(response.value(forHTTPHeaderField: "X-Upstream-Status"), "0")

    XCTAssertFalse(PublicRouteProxy.isAllowedURL(try XCTUnwrap(URL(string: "http://198.18.0.1/api"))))
    let fakeIp = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("198.18.0.42")))
    XCTAssertThrowsError(try PublicRouteProxy.validatedAddresses([fakeIp], allowFakeIp: false))
    XCTAssertEqual(try PublicRouteProxy.validatedAddresses([fakeIp], allowFakeIp: true), [fakeIp])
    let privateIp = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("192.168.1.1")))
    XCTAssertThrowsError(try PublicRouteProxy.validatedAddresses([privateIp], allowFakeIp: true))
    let nat64Public = NWEndpoint.Host.ipv6(try XCTUnwrap(IPv6Address("64:ff9b::223.5.5.5")))
    XCTAssertEqual(try PublicRouteProxy.validatedAddresses([nat64Public], allowFakeIp: false), [nat64Public])
    let nat64Private = NWEndpoint.Host.ipv6(try XCTUnwrap(IPv6Address("64:ff9b::192.168.1.1")))
    XCTAssertThrowsError(try PublicRouteProxy.validatedAddresses([nat64Private], allowFakeIp: true))
  }

  func testUpstreamHeaderMetadataIncludesMediaAndSessionHeaders() throws {
    let url = try XCTUnwrap(URL(string: "https://media.example.org/asset"))
    let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 206, httpVersion: "HTTP/1.1", headerFields: [
      "Content-Type": "video/mp4", "Content-Range": "bytes 0-7/100", "Set-Cookie": "session=sample; Path=/",
    ]))
    let headers = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(LocalProxyServer.upstreamHeaders(response).utf8)) as? [String: String])
    XCTAssertEqual(headers["content-type"], "video/mp4")
    XCTAssertEqual(headers["content-range"], "bytes 0-7/100")
    XCTAssertEqual(headers["set-cookie"], "session=sample; Path=/")
  }

#if os(iOS)
  func testWebParserRunsInAnEphemeralWebViewThroughThePublicProxy() async throws {
    guard #available(iOS 17.0, *) else { throw XCTSkip("Dynamic webpage parsing requires iOS 17") }
    let parserServer = try webParserFixture(html: """
      <!doctype html><script>window.addEventListener('load', () => {
        const video = document.createElement('video');
        video.preload = 'none'; video.src = 'https://media.example.org/clip.mp4'; document.body.append(video);
      });</script>
      """)
    defer { parserServer.stop() }

    let request = try webParserRequest(parserServer)
    let (data, response) = try await URLSession.shared.data(for: request)
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    let reply = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
    let text = try XCTUnwrap(reply["text"])
    let media = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    XCTAssertEqual(media["url"] as? String, "https://media.example.org/clip.mp4")
    XCTAssertEqual(media["type"] as? String, "mp4")
  }

  func testWebParserCancellationFinishesAnActiveRequest() throws {
    guard #available(iOS 17.0, *) else { throw XCTSkip("Dynamic webpage parsing requires iOS 17") }
    let loaded = expectation(description: "Parser reached its public upstream")
    loaded.assertForOverFulfill = false
    let finished = expectation(description: "Cancelled parser responded")
    let parserServer = try webParserFixture(html: "<!doctype html><body>No media</body>", onConnect: { loaded.fulfill() })
    defer { parserServer.stop() }
    let requestID = UUID().uuidString
    var status: Int?
    var requestError: Error?
    let task = session.dataTask(with: try webParserRequest(parserServer, requestID: requestID)) { _, response, error in
      status = (response as? HTTPURLResponse)?.statusCode
      requestError = error
      finished.fulfill()
    }
    task.resume()
    defer { task.cancel() }
    wait(for: [loaded], timeout: 10)
    XCTAssertEqual(try syncRequest(webParserCancellation(parserServer, requestID: requestID)).1.statusCode, 204)
    wait(for: [finished], timeout: 5)
    XCTAssertNil(requestError)
    XCTAssertEqual(status, 502)
  }

  func testWebParserCancellationBeforeStartupAndAuthorization() throws {
    guard #available(iOS 17.0, *) else { throw XCTSkip("Dynamic webpage parsing requires iOS 17") }
    let parserServer = try webParserFixture(html: "<!doctype html><body>No media</body>")
    defer { parserServer.stop() }
    let requestID = UUID().uuidString
    var cancellation = try webParserCancellation(parserServer, requestID: requestID)
    cancellation.setValue(nil, forHTTPHeaderField: "X-Panda-Token")
    XCTAssertEqual(try syncRequest(cancellation).1.statusCode, 401)
    cancellation.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    XCTAssertEqual(try syncRequest(cancellation).1.statusCode, 204)
    var request = try webParserRequest(parserServer, requestID: requestID)
    request.timeoutInterval = 5
    XCTAssertEqual(try syncRequest(request).1.statusCode, 502)
  }

  private func webParserFixture(html: String, onConnect: (() -> Void)? = nil) throws -> LocalProxyServer {
    let upstreamPort = try XCTUnwrap(NWEndpoint.Port(rawValue: server.port))
    let web = tempDir.appendingPathComponent("web")
    try html.write(to: web.appendingPathComponent("fixture.html"), atomically: true, encoding: .utf8)
    let publicAddress = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("8.8.8.8")))
    let relay = PublicRouteProxy(resolver: { _ in [publicAddress] }, connector: { _, _ in
      onConnect?()
      return NWConnection(host: .ipv4(.loopback), port: upstreamPort, using: .tcp)
    })
    let parserServer = LocalProxyServer(webRoot: web, storageRoot: tempDir.appendingPathComponent("parser"),
      platformName: "ios", appVersion: "1.2.1", sessionSecret: testKey, publicRoutes: relay)
    _ = try parserServer.start()
    return parserServer
  }

  private func webParserRequest(_ parserServer: LocalProxyServer, requestID: String? = nil) throws -> URLRequest {
    var request = URLRequest(url: try XCTUnwrap(URL(string: "\(parserServer.origin)/__panda/spider/sniff")))
    request.httpMethod = "POST"
    request.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    var payload = ["url": "http://parser.example.org/fixture.html"]
    if let requestID { payload["requestId"] = requestID }
    request.httpBody = try JSONSerialization.data(withJSONObject: payload)
    return request
  }

  private func webParserCancellation(_ parserServer: LocalProxyServer, requestID: String) throws -> URLRequest {
    var request = URLRequest(url: try XCTUnwrap(URL(string: "\(parserServer.origin)/__panda/spider/cancel")))
    request.httpMethod = "POST"
    request.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["requestId": requestID])
    return request
  }
#endif

  func testUnauthorizedRequestsAreRejected() throws {
    var req = URLRequest(url: URL(string: "\(server.origin)/__panda/storage/user-state")!)
    req.httpMethod = "GET"
    let (_, resp) = try syncRequest(req)
    XCTAssertEqual(resp.statusCode, 401)
  }

  func testStorageRoundTripAndInvalidKeyRejection() throws {
    let payload = Data("{\"favorites\":[\"db-1292052\"]}".utf8)
    var getReq = URLRequest(url: URL(string: "\(server.origin)/__panda/storage/user-state")!)
    getReq.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    let (_, missingResp) = try syncRequest(getReq)
    XCTAssertEqual(missingResp.statusCode, 404)

    var putReq = URLRequest(url: URL(string: "\(server.origin)/__panda/storage/user-state")!)
    putReq.httpMethod = "PUT"
    putReq.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    putReq.httpBody = payload
    let (_, putResp) = try syncRequest(putReq)
    XCTAssertEqual(putResp.statusCode, 204)

    let (getData, getResp) = try syncRequest(getReq)
    XCTAssertEqual(getResp.statusCode, 200)
    XCTAssertEqual(getData, payload)

    let replacement = Data("{\"favorites\":[]}".utf8)
    putReq.httpBody = replacement
    let (_, replacementResp) = try syncRequest(putReq)
    XCTAssertEqual(replacementResp.statusCode, 204)
    let (reloaded, reloadedResp) = try syncRequest(getReq)
    XCTAssertEqual(reloadedResp.statusCode, 200)
    XCTAssertEqual(reloaded, replacement)

    var badReq = URLRequest(url: URL(string: "\(server.origin)/__panda/storage/..%2Fescape")!)
    badReq.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    let (_, badResp) = try syncRequest(badReq)
    XCTAssertEqual(badResp.statusCode, 400)
  }

  func testDrpyStorageAcceptsFullBodyLimitWithHeaders() throws {
    let url = try XCTUnwrap(URL(string: "\(server.origin)/__panda/storage/drpy-routes"))
    var request = URLRequest(url: url)
    request.httpMethod = "PUT"
    request.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
    let payload = Data(("[" + String(repeating: " ", count: 8 * 1024 * 1024 - 2) + "]").utf8)
    request.httpBody = payload
    let (_, response) = try syncRequest(request)
    XCTAssertEqual(response.statusCode, 204)
    let target = tempDir.appendingPathComponent("storage/drpy-routes.json")
    XCTAssertEqual(try Data(contentsOf: target), payload)
  }

  func testStorageReadAndWriteErrors() throws {
    let target = tempDir.appendingPathComponent("storage/user-state.json")
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
    let marker = target.appendingPathComponent("marker")
    let original = Data("preserved".utf8)
    try original.write(to: marker)

    var request = URLRequest(url: URL(string: "\(server.origin)/__panda/storage/user-state")!)
    request.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    let (_, readResp) = try syncRequest(request)
    XCTAssertEqual(readResp.statusCode, 500)
    request.httpMethod = "PUT"
    request.httpBody = Data("{}".utf8)
    let (_, writeResp) = try syncRequest(request)
    XCTAssertEqual(writeResp.statusCode, 500)
    XCTAssertEqual(try Data(contentsOf: marker), original)
  }

  func testPlaylistRegistrationAndRetrieval() throws {
    let m3u8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nhttp://127.0.0.1/seg.ts\n#EXT-X-ENDLIST\n"
    var postReq = URLRequest(url: URL(string: "\(server.origin)/__panda/playlist")!)
    postReq.httpMethod = "POST"
    postReq.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    postReq.httpBody = Data(m3u8.utf8)
    let (postData, postResp) = try syncRequest(postReq)
    XCTAssertEqual(postResp.statusCode, 200)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: postData) as? [String: String])
    let id = try XCTUnwrap(json["id"])

    let getURL = URL(string: "\(server.origin)/__panda/playlist/\(testKey)/\(id).m3u8")!
    let (m3u8Data, m3u8Resp) = try syncRequest(URLRequest(url: getURL))
    XCTAssertEqual(m3u8Resp.statusCode, 200)
    XCTAssertEqual(m3u8Resp.value(forHTTPHeaderField: "Access-Control-Allow-Origin"), "*")
    XCTAssertEqual(String(data: m3u8Data, encoding: .utf8), m3u8)
  }

  private func encoded(_ address: String) -> String {
    Data(address.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  func testExtensionlessMP4ProbeAndSeeking() throws {
    let video = Data([0, 0, 0, 24]) + Data("ftypisom0000isommp42".utf8)
    try video.write(to: tempDir.appendingPathComponent("web/clip"))
    let base = "\(server.origin)/__panda/seg/\(testKey)?u="
    let segment = base + encoded(server.origin + "/clip")
    let mp4 = try XCTUnwrap(URL(string: segment + "&format=mp4"))
    var request = URLRequest(url: mp4)
    request.httpMethod = "HEAD"
    let (body, response) = try syncRequest(request)
    XCTAssertEqual(response.statusCode, 200)
    XCTAssertEqual(response.mimeType, "video/mp4")
    XCTAssertEqual(response.value(forHTTPHeaderField: "Content-Length"), String(video.count))
    XCTAssertTrue(body.isEmpty)

    request.httpMethod = "GET"
    for range in [0...1, 4...7, 12...(video.count - 1)] {
      let bounds = "\(range.lowerBound)-\(range.upperBound)"
      request.setValue("bytes=\(bounds)", forHTTPHeaderField: "Range")
      let (bytes, partial) = try syncRequest(request)
      XCTAssertEqual(partial.statusCode, 206)
      XCTAssertEqual(partial.mimeType, "video/mp4")
      XCTAssertEqual(partial.value(forHTTPHeaderField: "Content-Range"), "bytes \(bounds)/\(video.count)")
      XCTAssertEqual(partial.value(forHTTPHeaderField: "Accept-Ranges"), "bytes")
      XCTAssertEqual(partial.value(forHTTPHeaderField: "Content-Length"), String(range.count))
      XCTAssertEqual(bytes, video[range])
    }
    let raw = try XCTUnwrap(URL(string: segment))
    XCTAssertEqual(try syncRequest(URLRequest(url: raw)).1.mimeType, "application/octet-stream")
    let html = try XCTUnwrap(URL(string: base + encoded(server.origin + "/index.html") + "&format=mp4"))
    XCTAssertEqual(try syncRequest(URLRequest(url: html)).1.mimeType, "text/html")
    let invalid = try XCTUnwrap(URL(string: "\(server.origin)/__panda/seg/invalid?format=mp4"))
    var unauthorized = URLRequest(url: invalid)
    unauthorized.httpMethod = "HEAD"
    XCTAssertEqual(try syncRequest(unauthorized).1.statusCode, 401)
  }

  func testAirPlayRelayServesOnlyPreparedMediaAndRevokesItOnStop() throws {
    let segment = "\(server.origin)/__panda/seg/\(testKey)?u=\(encoded(server.origin + "/index.html"))"
    let playlist = """
      #EXTM3U
      #EXT-X-KEY:METHOD=AES-128,URI="\(segment)"
      #EXTINF:4.0,
      \(segment)
      #EXT-X-ENDLIST
      """
    func register(_ text: String) throws -> String {
      var registration = URLRequest(url: try XCTUnwrap(URL(string: "\(server.origin)/__panda/playlist")))
      registration.httpMethod = "POST"
      registration.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
      registration.httpBody = Data(text.utf8)
      let (data, registered) = try syncRequest(registration)
      XCTAssertEqual(registered.statusCode, 200)
      let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
      let playlistID = try XCTUnwrap(json["id"])
      return "\(server.origin)/__panda/playlist/\(testKey)/\(playlistID).m3u8"
    }
    let variant = try register(playlist)
    let audio = try register("#EXTM3U\n#EXTINF:4.0,\n\(segment)\n#EXT-X-ENDLIST")
    let playback = try register("""
      #EXTM3U
      #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Stereo",URI="\(audio)"
      #EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="a"
      \(variant)
      """)
    let relay = try server.prepareAirPlay(url: playback, format: "hls", localAddress: .loopback)
    let address = try XCTUnwrap(URL(string: relay.url))

    let (body, response) = try syncRequest(URLRequest(url: address))
    XCTAssertEqual(response.statusCode, 200)
    let master = try XCTUnwrap(String(data: body, encoding: .utf8))
    XCTAssertFalse(master.contains(testKey))
    XCTAssertFalse(master.contains(server.origin))
    let variantPath = try XCTUnwrap(master.split(separator: "\n").first { $0.hasPrefix("/play/") })
    let manifestURL = try XCTUnwrap(URL(string: String(variantPath), relativeTo: address))
    let manifest = try XCTUnwrap(String(data: try syncRequest(URLRequest(url: manifestURL)).0, encoding: .utf8))
    let resourcePath = try XCTUnwrap(manifest.split(separator: "\n").first { $0.hasPrefix("/play/") })
    XCTAssertTrue(manifest.contains("URI=\"\(resourcePath)\""))
    let audioLine = try XCTUnwrap(master.split(separator: "\n").first { $0.hasPrefix("#EXT-X-MEDIA:") })
    let audioPath = try XCTUnwrap(String(audioLine).components(separatedBy: "URI=\"").last?.split(separator: "\"").first)
    let audioURL = try XCTUnwrap(URL(string: String(audioPath), relativeTo: address))
    let audioManifest = try XCTUnwrap(String(data: try syncRequest(URLRequest(url: audioURL)).0, encoding: .utf8))
    XCTAssertTrue(audioManifest.contains(String(resourcePath)))
    let resource = try XCTUnwrap(URL(string: String(resourcePath), relativeTo: address))
    let (video, mediaResponse) = try syncRequest(URLRequest(url: resource))
    XCTAssertEqual(mediaResponse.statusCode, 200)
    XCTAssertEqual(String(data: video, encoding: .utf8), "<!doctype html><title>Panda</title>")

    var rangeRequest = URLRequest(url: resource)
    rangeRequest.setValue("bytes=2-8", forHTTPHeaderField: "Range")
    let (slice, sliceResponse) = try syncRequest(rangeRequest)
    XCTAssertEqual(sliceResponse.statusCode, 206)
    XCTAssertEqual(sliceResponse.value(forHTTPHeaderField: "Content-Range"), "bytes 2-8/\(video.count)")
    XCTAssertEqual(String(data: slice, encoding: .utf8), "doctype")

    var head = URLRequest(url: address)
    head.httpMethod = "HEAD"
    let (headBody, headResponse) = try syncRequest(head)
    XCTAssertTrue(headBody.isEmpty)
    XCTAssertEqual(headResponse.value(forHTTPHeaderField: "Content-Length"), String(body.count))
    let config = try XCTUnwrap(URL(string: "/__panda/config.json", relativeTo: address))
    XCTAssertEqual(try syncRequest(URLRequest(url: config)).1.statusCode, 404)
    XCTAssertThrowsError(try server.prepareAirPlay(url: "\(server.origin)/index.html", format: "mp4", localAddress: .loopback))

    var stop = URLRequest(url: try XCTUnwrap(URL(string: "\(server.origin)/__panda/cast/stop")))
    stop.httpMethod = "POST"
    stop.httpBody = try JSONSerialization.data(withJSONObject: ["id": relay.id])
    XCTAssertEqual(try syncRequest(stop).1.statusCode, 401)
    stop.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
    XCTAssertEqual(try syncRequest(stop).1.statusCode, 200)
    var closed = URLRequest(url: address, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
    closed.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    XCTAssertThrowsError(try syncRequest(closed))
  }

  func testNativeBrotliDecompressionRoundTrip() throws {
    let original = Data(String(repeating: "<d>Panda 弹幕测试</d>", count: 40).utf8)
    let compressed = try compressBrotli(original)
    let decompressed = LocalProxyServer.decompressBrotli(compressed)
    XCTAssertEqual(decompressed, original)
  }

  func testEnsureRunningRecoversAfterStopAndReleaseMemoryTrimsOldPlaylists() throws {
    var playlistIDs: [String] = []
    for index in 0..<6 {
      var postReq = URLRequest(url: try XCTUnwrap(URL(string: "\(server.origin)/__panda/playlist")))
      postReq.httpMethod = "POST"
      postReq.setValue(testKey, forHTTPHeaderField: "X-Panda-Token")
      postReq.httpBody = Data("#EXTM3U\n#EXTINF:4.0,\nhttp://127.0.0.1/\(index).ts\n".utf8)
      let (data, resp) = try syncRequest(postReq)
      XCTAssertEqual(resp.statusCode, 200)
      let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
      playlistIDs.append(try XCTUnwrap(json["id"]))
    }

    server.releaseMemory()
    let evictedURL = try XCTUnwrap(URL(string: "\(server.origin)/__panda/playlist/\(testKey)/\(playlistIDs[0]).m3u8"))
    XCTAssertEqual(try syncRequest(URLRequest(url: evictedURL)).1.statusCode, 404)
    let retainedURL = try XCTUnwrap(URL(string: "\(server.origin)/__panda/playlist/\(testKey)/\(playlistIDs[5]).m3u8"))
    XCTAssertEqual(try syncRequest(URLRequest(url: retainedURL)).1.statusCode, 200)

    server.stop()
    XCTAssertEqual(server.port, 0)
    _ = try server.ensureRunning()
    XCTAssertNotEqual(server.port, 0)
    let recoveredURL = try XCTUnwrap(URL(string: "\(server.origin)/__panda/config.json"))
    XCTAssertEqual(try syncRequest(URLRequest(url: recoveredURL)).1.statusCode, 200)
  }

  func testConcurrentRequestsCompleteCleanly() throws {
    let count = 16
    let group = DispatchGroup()
    let lock = NSLock()
    var statuses: [Int] = []
    let url = try XCTUnwrap(URL(string: "\(server.origin)/index.html"))
    for _ in 0..<count {
      group.enter()
      session.dataTask(with: URLRequest(url: url)) { _, response, _ in
        if let http = response as? HTTPURLResponse {
          lock.lock()
          statuses.append(http.statusCode)
          lock.unlock()
        }
        group.leave()
      }.resume()
    }
    XCTAssertEqual(group.wait(timeout: .now() + 15), .success)
    XCTAssertEqual(statuses.count, count)
    XCTAssertTrue(statuses.allSatisfy { $0 == 200 })
  }

  private func compressBrotli(_ input: Data) throws -> Data {
    let dstCapacity = max(4096, input.count * 2)
    let dst = UnsafeMutablePointer<UInt8>.allocate(capacity: dstCapacity)
    defer { dst.deallocate() }
    let encodedSize = input.withUnsafeBytes { rawBuf -> Int in
      guard let srcBase = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return 0 }
      return compression_encode_buffer(dst, dstCapacity, srcBase, input.count, nil, COMPRESSION_BROTLI)
    }
    XCTAssertGreaterThan(encodedSize, 0)
    return Data(bytes: dst, count: encodedSize)
  }

  private func syncRequest(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
    let exp = expectation(description: "HTTP request")
    var outData = Data()
    var outResp: HTTPURLResponse?
    var outErr: Error?
    (session ?? URLSession.shared).dataTask(with: request) { data, response, error in
      outData = data ?? Data()
      outResp = response as? HTTPURLResponse
      outErr = error
      exp.fulfill()
    }.resume()
    wait(for: [exp], timeout: 20)
    if let outErr { throw outErr }
    return (outData, try XCTUnwrap(outResp))
  }
}
