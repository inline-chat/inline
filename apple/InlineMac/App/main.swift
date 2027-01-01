import AppKit
import InlineMacUI
import Logger

PerformanceTrace.event("MacProcessEntry", category: .launch)
// First use decides the class: an open context menu takes events before the app's key monitors.
let app = ContextMenuApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
