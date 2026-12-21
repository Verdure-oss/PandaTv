import Foundation
import Network
import WebKit

@available(iOS 17.0, *)
@MainActor
final class TvBoxPageSniffer: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
  typealias AuthenticationHandler = (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)
  private static var running = 0
  private static var requests: [String: TvBoxPageSniffer] = [:]
  private static var cancelled: Set<String> = []
  private static let channel = "pandaTvBoxMedia"
  private let page: URL
  private let headers: [String: String]
  private let view: WKWebView
  private let authenticate: AuthenticationHandler
  private let timeoutSeconds: TimeInterval
  private var continuation: CheckedContinuation<String?, Never>?
  private var timeout: Task<Void, Never>?
  private var readingCookies = false

  static func sniff(_ page: URL, headers: [String: String], proxy: ProxyConfiguration,
                    authenticate: @escaping AuthenticationHandler, requestID: String? = nil,
                    timeout: TimeInterval = 12) async -> String? {
    if let requestID, cancelled.remove(requestID) != nil { return nil }
    guard running < 2, requestID.map({ requests[$0] == nil }) ?? true else { return nil }
    running += 1
    let request = TvBoxPageSniffer(page, headers: headers, proxy: proxy, authenticate: authenticate, timeoutSeconds: timeout)
    if let requestID { requests[requestID] = request }
    defer {
      running -= 1
      if let requestID { requests[requestID] = nil }
    }
    return await request.run()
  }

  static func cancel(_ requestID: String) {
    if let request = requests[requestID] {
      request.finish(nil)
    } else {
      if cancelled.count >= 64 { cancelled.removeAll(keepingCapacity: true) }
      cancelled.insert(requestID)
    }
  }

  private init(_ page: URL, headers: [String: String], proxy: ProxyConfiguration, authenticate: @escaping AuthenticationHandler, timeoutSeconds: TimeInterval) {
    self.page = page
    self.authenticate = authenticate
    self.timeoutSeconds = max(1, timeoutSeconds)
    self.headers = headers.filter { key, value in
      !["cookie", "authorization"].contains(key.lowercased()) && LocalProxyServer.isPlaybackHeader(key, value)
    }
    let config = WKWebViewConfiguration()
    let store = WKWebsiteDataStore.nonPersistent()
    store.proxyConfigurations = [proxy]
    config.websiteDataStore = store
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    view = WKWebView(frame: .zero, configuration: config)
    super.init()
    let content = view.configuration.userContentController
    content.add(self, contentWorld: .defaultClient, name: Self.channel)
    content.addUserScript(WKUserScript(source: Self.detectMedia, injectionTime: .atDocumentEnd,
      forMainFrameOnly: false, in: .defaultClient))
    view.navigationDelegate = self
  }

  private func run() async -> String? {
    await withCheckedContinuation { continuation in
      self.continuation = continuation
      let sleepNanos = UInt64(timeoutSeconds * 1_000_000_000)
      timeout = Task { [weak self] in
        try? await Task.sleep(nanoseconds: sleepNanos)
        if !Task.isCancelled { self?.finish(nil) }
      }
      var request = URLRequest(url: page)
      for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
      view.load(request)
    }
  }

  private func finish(_ result: String?) {
    guard let continuation else { return }
    self.continuation = nil
    timeout?.cancel()
    timeout = nil
    view.stopLoading()
    // Keep a teardown delegate so late 407 proxy challenges from aborting loads never surface a system prompt.
    view.navigationDelegate = TeardownProxyAuthDelegate.shared
    view.configuration.userContentController.removeScriptMessageHandler(forName: Self.channel, contentWorld: .defaultClient)
    view.configuration.userContentController.removeAllUserScripts()
    view.loadHTMLString("", baseURL: nil)
    continuation.resume(returning: result)
  }

  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
               completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    if continuation == nil {
      completionHandler(challenge.protectionSpace.isProxy() ? .cancelAuthenticationChallenge : .performDefaultHandling, nil)
      return
    }
    let (disposition, credential) = authenticate(challenge)
    completionHandler(disposition, credential)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    guard continuation != nil, !readingCookies else { return }
    let nsError = error as NSError
    if nsError.code == NSURLErrorCancelled || (nsError.domain == "WebKitErrorDomain" && nsError.code == 102) { return }
    finish(nil)
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let allowed = continuation != nil && action.targetFrame != nil && action.request.url.map(PublicRouteProxy.isAllowedURL) == true
    decisionHandler(allowed ? .allow : .cancel)
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigation: WKNavigationResponse,
    decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    guard continuation != nil, let url = navigation.response.url, PublicRouteProxy.isAllowedURL(url) else {
      decisionHandler(.cancel)
      return
    }
    if let response = navigation.response as? HTTPURLResponse, (200...299).contains(response.statusCode),
      capture(url, type: response.mimeType, referer: page) {
      decisionHandler(.cancel)
    } else { decisionHandler(.allow) }
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == Self.channel, let candidates = message.body as? [[String: String]],
      let referer = message.frameInfo.request.url, PublicRouteProxy.isAllowedURL(referer) else { return }
    for item in candidates.prefix(24) {
      if let value = item["url"], let url = URL(string: value), capture(url, type: item["type"], referer: referer) { return }
    }
  }

  private func capture(_ url: URL, type: String?, referer: URL) -> Bool {
    guard continuation != nil, !readingCookies, PublicRouteProxy.isAllowedURL(url) else { return false }
    let mime = type?.lowercased().split(separator: ";").first.map(String.init) ?? ""
    if mime == "text/html" || mime == "application/json" { return false }
    let ext = url.pathExtension.lowercased()
    let format: String
    if ext == "m3u8" || ["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl"].contains(mime) {
      format = "hls"
    } else if ext == "mp4" || mime == "video/mp4" { format = "mp4" }
    else { return false }
    readingCookies = true
    view.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
      guard let self else { return }
      var forwarded = self.headers
      if !forwarded.keys.contains(where: { $0.lowercased() == "referer" }) { forwarded["referer"] = referer.absoluteString }
      let cookie = cookies.filter { Self.matches($0, url) }.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
      if !cookie.isEmpty, LocalProxyServer.isPlaybackHeader("cookie", cookie) { forwarded["cookie"] = cookie }
      let media: [String: Any] = ["url": url.absoluteString, "type": format, "parse": 0, "header": forwarded]
      let data = try? JSONSerialization.data(withJSONObject: media)
      self.finish(data.map { String(decoding: $0, as: UTF8.self) })
    }
    return true
  }

  private static func matches(_ cookie: HTTPCookie, _ url: URL) -> Bool {
    let host = url.host?.lowercased() ?? ""
    let domain = cookie.domain.lowercased()
    let sameHost = domain.hasPrefix(".") ? host == String(domain.dropFirst()) || host.hasSuffix(domain) : host == domain
    let path = url.path.isEmpty ? "/" : url.path
    let samePath = path == cookie.path || path.hasPrefix(cookie.path.hasSuffix("/") ? cookie.path : cookie.path + "/")
    return sameHost && samePath && (!cookie.isSecure || url.scheme == "https") && (cookie.expiresDate.map { $0 > Date() } ?? true)
  }

  private static let detectMedia = """
    (() => {
      const report = window.webkit.messageHandlers.pandaTvBoxMedia;
      const scan = () => {
        const rows = Array.from(document.querySelectorAll('video, video source')).slice(0, 16).map(element => ({
          url: element.currentSrc || element.src || '', type: element.type || ''
        }));
        for (const entry of performance.getEntriesByType('resource').slice(-32)) {
          if (/\\.(?:m3u8|mp4)(?:[?#]|$)/i.test(entry.name)) rows.push({url: entry.name});
        }
        report.postMessage(rows.slice(0, 24));
      };
      scan();
      const time = setInterval(scan, 250);
      setTimeout(() => clearInterval(time), 12000);
    })();
    """
}

@available(iOS 17.0, *)
final class TeardownProxyAuthDelegate: NSObject, WKNavigationDelegate {
  static let shared = TeardownProxyAuthDelegate()

  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
               completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    completionHandler(challenge.protectionSpace.isProxy() ? .cancelAuthenticationChallenge : .performDefaultHandling, nil)
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
               decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    decisionHandler(.cancel)
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigation: WKNavigationResponse,
               decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    decisionHandler(.cancel)
  }
}
