import AppKit
import Foundation

// Minimal native folder picker used by git-web on macOS.
// The server calls this helper instead of `osascript`: a real NSOpenPanel is
// centered, activates the process, and cannot open behind the workbench.

let arguments = CommandLine.arguments
let startPath = arguments.count > 1 ? arguments[1] : ""

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let panel = NSOpenPanel()
panel.canChooseFiles = false
panel.canChooseDirectories = true
panel.allowsMultipleSelection = false
panel.canCreateDirectories = false
panel.prompt = "选择"
panel.message = "选择 Git 仓库"
panel.level = .floating
if !startPath.isEmpty {
    var isDirectory: ObjCBool = false
    if FileManager.default.fileExists(atPath: startPath, isDirectory: &isDirectory),
       isDirectory.boolValue {
        panel.directoryURL = URL(fileURLWithPath: startPath)
    }
}
panel.center()
if let screen = NSScreen.main?.visibleFrame {
    let frame = panel.frame
    panel.setFrameOrigin(NSPoint(
        x: screen.midX - frame.width / 2,
        y: screen.midY - frame.height / 2
    ))
}
panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
panel.level = .floating

// A process launched by launchd cannot usually steal focus.  Ask Finder to
// activate first; the panel then comes to the current Space above the app.
let previousApp = NSWorkspace.shared.frontmostApplication
if let finder = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first {
    finder.activate(options: [.activateIgnoringOtherApps])
}
app.activate(ignoringOtherApps: true)
panel.makeKeyAndOrderFront(nil)

let response = panel.runModal()

// Give focus back to whatever the person was using before the picker.
previousApp?.activate(options: [.activateIgnoringOtherApps])

if response == .OK, let url = panel.url {
    print(url.path)
} else {
    print("")
}
