import UIKit
import WebKit

final class WebShellViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
  private var webView: WKWebView!
  private var proxyServer: LocalProxyServer?
  private var bootErrorLabel: UILabel?
  private var bootRetryButton: UIButton?
  private var isFullscreen = false
  private var hasFinishedNavigation = false
  private var recoveryTimestamps: [TimeInterval] = []
  private let configureWebView: (WKWebViewConfiguration) -> Void

  init(configureWebView: @escaping (WKWebViewConfiguration) -> Void = { _ in }) {
    self.configureWebView = configureWebView
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) {
    self.configureWebView = { _ in }
    super.init(coder: coder)
  }

  static var browsingOrientations: UIInterfaceOrientationMask {
    UIDevice.current.userInterfaceIdiom == .pad ? .all : .portrait
  }

  override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
    isFullscreen ? .landscape : Self.browsingOrientations
  }

  override var preferredStatusBarStyle: UIStatusBarStyle {
    .lightContent
  }

  override var prefersStatusBarHidden: Bool {
    isFullscreen
  }

  override var prefersHomeIndicatorAutoHidden: Bool {
    isFullscreen
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = UIColor(red: 14.0 / 255.0, green: 13.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0)
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleWillEnterForeground),
      name: UIApplication.willEnterForegroundNotification,
      object: nil
    )
    startServerAndLoadWebView()
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    proxyServer?.stop()
  }

  override func didReceiveMemoryWarning() {
    super.didReceiveMemoryWarning()
    proxyServer?.releaseMemory()
    webView?.evaluateJavaScript("window.dispatchEvent(new Event('panda:memory-warning'))", completionHandler: nil)
  }

  @objc func handleWillEnterForeground() {
    guard let server = proxyServer, let webView else { return }
    do {
      let originChanged = try server.ensureRunning()
      if originChanged {
        installBootstrapScript(on: webView.configuration.userContentController, server: server)
        loadCurrentOrigin(in: webView, server: server)
      } else if webView.url == nil {
        loadCurrentOrigin(in: webView, server: server)
      }
    } catch {
      showBootError(error.localizedDescription)
    }
  }

  private func startServerAndLoadWebView() {
    let webRoot = Bundle.main.url(forResource: "WebBundle", withExtension: nil)
      ?? Bundle.main.bundleURL.appendingPathComponent("WebBundle")
    let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    let storageRoot = appSupport.appendingPathComponent("panda-storage", isDirectory: true)
    let platform = UIDevice.current.userInterfaceIdiom == .pad ? "ipados" : "ios"
    let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.2.3"

    let server = LocalProxyServer(
      webRoot: webRoot,
      storageRoot: storageRoot,
      platformName: platform,
      appVersion: version
    )
    server.onNativeAction = { [weak self] event in
      self?.handleNativeAction(event)
    }

    do {
      _ = try server.start()
    } catch {
      showBootError(error.localizedDescription)
      return
    }
    self.proxyServer = server

    let config = WKWebViewConfiguration()
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    config.allowsPictureInPictureMediaPlayback = true
    config.allowsAirPlayForMediaPlayback = true
    configureWebView(config)

    installBootstrapScript(on: config.userContentController, server: server)

    let wv = WKWebView(frame: view.bounds, configuration: config)
    wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    wv.isOpaque = false
    wv.backgroundColor = view.backgroundColor
    wv.scrollView.backgroundColor = view.backgroundColor
    wv.scrollView.contentInsetAdjustmentBehavior = .never
    wv.scrollView.bounces = false
    wv.allowsBackForwardNavigationGestures = false
    wv.navigationDelegate = self
    wv.uiDelegate = self
    view.addSubview(wv)
    self.webView = wv

    loadCurrentOrigin(in: wv, server: server)
  }

  private func installBootstrapScript(on contentController: WKUserContentController, server: LocalProxyServer) {
    let bootstrapPayload: [String: Any] = [
      "token": server.sessionSecret,
      "platform": server.platformName,
      "version": server.appVersion,
      "arch": "arm64",
      "origin": server.origin,
    ]
    guard let jsonData = try? JSONSerialization.data(withJSONObject: bootstrapPayload),
          let jsonText = String(data: jsonData, encoding: .utf8)
    else { return }
    let existing = contentController.userScripts.filter { !$0.source.hasPrefix("window.__PANDA_NATIVE__ = ") }
    contentController.removeAllUserScripts()
    for script in existing {
      contentController.addUserScript(script)
    }
    let script = WKUserScript(
      source: "window.__PANDA_NATIVE__ = \(jsonText);",
      injectionTime: .atDocumentStart,
      forMainFrameOnly: true
    )
    contentController.addUserScript(script)
  }

  private func loadCurrentOrigin(in webView: WKWebView, server: LocalProxyServer) {
    hasFinishedNavigation = false
    let fragment = webView.url?.fragment.map { "#\($0)" } ?? ""
    if let url = URL(string: "\(server.origin)/index.html\(fragment)") {
      webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }
  }

  private func handleNativeAction(_ event: NativeActionEvent) {
    switch event.name {
    case "fullscreen":
      setFullscreen((event.payload["enabled"] as? Bool) ?? false)

    case "open-url":
      if let raw = event.payload["url"] as? String,
         let url = URL(string: raw),
         let scheme = url.scheme?.lowercased(),
         scheme == "https" || scheme == "http"
      {
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
      }

    default:
      break
    }
  }

  func setFullscreen(_ enabled: Bool) {
    guard isFullscreen != enabled else { return }
    isFullscreen = enabled
    guard let scene = viewIfLoaded?.window?.windowScene else { return }

    UIView.animate(withDuration: 0.2) {
      self.setNeedsStatusBarAppearanceUpdate()
    }
    setNeedsUpdateOfHomeIndicatorAutoHidden()

    let target: UIInterfaceOrientation?
    if enabled && !scene.interfaceOrientation.isLandscape {
      target = .landscapeRight
    } else if !enabled && Self.browsingOrientations == .portrait && scene.interfaceOrientation != .portrait {
      target = .portrait
    } else {
      target = nil
    }

    if #available(iOS 16.0, *) {
      setNeedsUpdateOfSupportedInterfaceOrientations()
      if let target {
        let mask: UIInterfaceOrientationMask = target == .landscapeRight ? .landscapeRight : .portrait
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { error in
          NSLog("Panda orientation request failed: %@", error.localizedDescription)
        }
      }
    } else {
      if let target {
        // UIKit pairs interface landscape values with the opposite device-orientation values.
        UIDevice.current.setValue(target.rawValue, forKey: "orientation")
      }
      UIViewController.attemptRotationToDeviceOrientation()
    }
  }

  private func showBootError(_ message: String) {
    if let existing = bootErrorLabel {
      existing.isHidden = false
      existing.text = "Panda 启动失败：\(message)"
      view.bringSubviewToFront(existing)
      if let button = bootRetryButton {
        button.isHidden = false
        view.bringSubviewToFront(button)
      }
      return
    }
    let label = UILabel()
    label.translatesAutoresizingMaskIntoConstraints = false
    label.textColor = UIColor(red: 239.0 / 255.0, green: 234.0 / 255.0, blue: 226.0 / 255.0, alpha: 1.0)
    label.font = .systemFont(ofSize: 15)
    label.numberOfLines = 0
    label.textAlignment = .center
    label.text = "Panda 启动失败：\(message)"
    view.addSubview(label)
    bootErrorLabel = label

    var buttonConfig = UIButton.Configuration.filled()
    buttonConfig.title = "重新加载"
    buttonConfig.baseBackgroundColor = UIColor(red: 239.0 / 255.0, green: 234.0 / 255.0, blue: 226.0 / 255.0, alpha: 1.0)
    buttonConfig.baseForegroundColor = UIColor(red: 14.0 / 255.0, green: 13.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0)
    buttonConfig.cornerStyle = .medium
    buttonConfig.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 22, bottom: 10, trailing: 22)
    let button = UIButton(configuration: buttonConfig)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.addTarget(self, action: #selector(handleManualReload), for: .touchUpInside)
    view.addSubview(button)
    bootRetryButton = button

    NSLayoutConstraint.activate([
      label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      label.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -24),
      label.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
      label.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
      button.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      button.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 16),
    ])
  }

  private func hideBootError() {
    bootErrorLabel?.isHidden = true
    bootRetryButton?.isHidden = true
  }

  @objc private func handleManualReload() {
    recoveryTimestamps.removeAll()
    hideBootError()
    guard let server = proxyServer, let webView else {
      startServerAndLoadWebView()
      return
    }
    do {
      let originChanged = try server.ensureRunning()
      if originChanged {
        installBootstrapScript(on: webView.configuration.userContentController, server: server)
      }
      loadCurrentOrigin(in: webView, server: server)
    } catch {
      showBootError(error.localizedDescription)
    }
  }

  private func recoverFromWebContentTermination(_ webView: WKWebView) {
    let now = ProcessInfo.processInfo.systemUptime
    recoveryTimestamps = recoveryTimestamps.filter { now - $0 < 60 }
    if recoveryTimestamps.count >= 3 {
      showBootError("页面进程多次停止，请点击重新加载。")
      return
    }
    let lastAttempt = recoveryTimestamps.last ?? 0
    recoveryTimestamps.append(now)
    hideBootError()
    NSLog("Panda WebContent process terminated, reload attempt %d", recoveryTimestamps.count)

    let performReload = { [weak self, weak webView] in
      guard let self, let webView else { return }
      guard let server = self.proxyServer else {
        self.showBootError("页面进程已停止，请点击重新加载。")
        return
      }
      do {
        let originChanged = try server.ensureRunning()
        webView.stopLoading()
        if originChanged || !self.hasFinishedNavigation || webView.url == nil {
          if originChanged {
            self.installBootstrapScript(on: webView.configuration.userContentController, server: server)
          }
          self.loadCurrentOrigin(in: webView, server: server)
        } else if webView.reloadFromOrigin() == nil {
          self.loadCurrentOrigin(in: webView, server: server)
        }
      } catch {
        self.showBootError(error.localizedDescription)
      }
    }

    if lastAttempt > 0 && now - lastAttempt < 2 {
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: performReload)
    } else {
      performReload()
    }
  }

  // MARK: - WKNavigationDelegate

  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
               completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    let space = challenge.protectionSpace
    let internalPort = proxyServer?.publicProxyPort ?? 0
    if space.isProxy(), internalPort != 0,
       ["127.0.0.1", "localhost"].contains(space.host.lowercased()),
       space.port == Int(internalPort) {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    completionHandler(.performDefaultHandling, nil)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code != NSURLErrorCancelled { showBootError(error.localizedDescription) }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code != NSURLErrorCancelled { showBootError(error.localizedDescription) }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    hasFinishedNavigation = true
    hideBootError()
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    recoverFromWebContentTermination(webView)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }
    if url.host == "127.0.0.1" || url.host == "localhost" || url.scheme == "about" || url.scheme == "blob" {
      decisionHandler(.allow)
      return
    }
    if navigationAction.navigationType == .linkActivated,
       let scheme = url.scheme?.lowercased(),
       scheme == "http" || scheme == "https"
    {
      UIApplication.shared.open(url, options: [:], completionHandler: nil)
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url,
       let scheme = url.scheme?.lowercased(),
       scheme == "http" || scheme == "https"
    {
      UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }
    return nil
  }
}
