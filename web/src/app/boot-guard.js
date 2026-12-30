// Inline boot guard. A classic script loaded from <head> before the app's
// module and stylesheet, served as is. While a deploy swaps two builds, a page
// of one build can ask the other for its files; without them no module runs
// and the page would stay blank. This shows a line instead and loads the page
// again, for about two minutes. The app ends it with an "inline-shown" event
// once it has rendered (main.tsx). Plain nodes and the style object only,
// which the content policy allows.
;(function () {
  var KEY = "inline.boot.retries"
  var WAITS = [2, 4, 8, 16, 30, 30, 30]
  var missing = false
  var screen

  function retries() {
    try {
      return Number(window.sessionStorage.getItem(KEY)) || 0
    } catch {
      return 0
    }
  }
  /** False when it cannot be kept: retries nobody counts would never end. */
  function keep(count) {
    try {
      if (count) window.sessionStorage.setItem(KEY, String(count))
      else window.sessionStorage.removeItem(KEY)
      return true
    } catch {
      return false
    }
  }
  function reload() {
    window.location.reload()
  }

  function show(text, failed) {
    if (screen) screen.remove()
    screen = document.createElement("div")
    screen.setAttribute("role", failed ? "alert" : "status")
    screen.style.cssText = "position:fixed;inset:0;z-index:1;padding:25vh 24px 0;text-align:center;font:15px system-ui"
    screen.style.background = document.documentElement.style.backgroundColor || "Canvas"
    var line = document.createElement("p")
    line.textContent = text
    screen.append(line)
    if (failed) {
      var button = document.createElement("button")
      button.type = "button"
      button.textContent = "Reload"
      button.addEventListener("click", reload)
      screen.append(button)
    }
    var shown = screen
    if (document.body) document.body.append(shown)
    else
      document.addEventListener("DOMContentLoaded", function () {
        if (shown === screen) document.body.append(shown)
      })
  }

  function giveUp() {
    // The next load, whoever asks for it, starts counting again.
    keep(0)
    show("Inline couldn't load. Check your connection, then reload.", true)
    window.addEventListener("online", reload)
  }

  function onError(event) {
    var target = event.target
    if (missing || !target) return
    // Not `modulepreload`: a preload may fail and its module still load.
    var url = target.tagName === "SCRIPT" ? target.src : target.tagName === "LINK" && target.rel === "stylesheet" ? target.href : ""
    if (url.indexOf(window.location.origin + "/assets/") !== 0) return
    missing = true
    var count = retries()
    if (!navigator.onLine || count >= WAITS.length || !keep(count + 1)) return giveUp()
    show("Loading Inline…")
    setTimeout(function () {
      if (navigator.onLine) reload()
      else giveUp()
    }, WAITS[count] * 1000)
  }

  function onShown() {
    // Rendered without its stylesheet: the screen stays over it until the next load.
    if (missing) return
    window.removeEventListener("error", onError, true)
    window.removeEventListener("inline-shown", onShown)
    keep(0)
    if (screen) screen.remove()
    screen = undefined
  }

  window.addEventListener("error", onError, true)
  window.addEventListener("inline-shown", onShown)
  // Loading again: the line is there from the start, not blank in between.
  if (retries()) show("Loading Inline…")
})()
