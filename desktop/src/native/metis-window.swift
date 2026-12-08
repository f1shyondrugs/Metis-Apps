// Dedicated MET-147 helper. No desktop backend or input-event fallback is linked.
import AppKit
import ApplicationServices
import ScreenCaptureKit
import Darwin

typealias Object = [String: Any]
struct Denied: Error { let message: String; init(_ s: String) { message = s } }
func checkSession() throws {
    guard AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(),
          let s = CGSessionCopyCurrentDictionary() as? Object,
          s[kCGSessionOnConsoleKey as String] as? Bool == true,
          s["CGSSessionScreenIsLocked"] as? Bool != true else { throw Denied("Screen Recording, Accessibility and an unlocked console are required") }
}
func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &v) == .success ? v : nil
}
// macOS has no public AX-window to CGWindowID mapping. Resolve the read-only
// bridge optionally; never guess from title, bounds, order or focused window.
typealias WindowNumber = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
let windowNumber: WindowNumber? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow").map { unsafeBitCast($0, to: WindowNumber.self) }
func number(_ ax: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    guard let fn = windowNumber, fn(ax, &id) == .success, id != 0 else { return nil }
    return id
}
func pidOf(_ ax: AXUIElement) -> pid_t {
    var p: pid_t = -1
    return AXUIElementGetPid(ax, &p) == .success ? p : -1
}
func buttons(_ e: AXUIElement) -> Bool {
    var actions: CFArray?
    return attribute(e,"AXRole") as? String == "AXButton" &&
        attribute(e,"AXEnabled") as? Bool == true &&
        AXUIElementCopyActionNames(e,&actions) == .success &&
        (actions as? [String])?.contains("AXPress") == true
}
@available(macOS 14.0, *)
struct Target {
    let sc: SCWindow
    let ax: AXUIElement
    let app: NSRunningApplication
    let launch: Date
    let bundle: String
    let generation = UUID().uuidString
    func valid() throws {
        try checkSession()
        guard let minimized = attribute(ax, "AXMinimized") as? Bool, !minimized else {
            throw Denied("Shared window is minimized or its state cannot be verified")
        }
        let p = app.processIdentifier
        guard !app.isTerminated, let live = NSRunningApplication(processIdentifier:p),
              live.launchDate == launch, live.bundleIdentifier == bundle,
              sc.owningApplication?.processID == p, pidOf(ax) == p, number(ax) == sc.windowID,
              let rows = attribute(AXUIElementCreateApplication(p),"AXWindows") as? [AXUIElement],
              rows.contains(where:{ CFEqual($0, ax) }) else { throw Denied("Window generation expired") }
    }
    // Arbitrary apps can expose embedded terminals/login forms with ordinary AX
    // roles. Positively identify system document apps rather than blacklisting titles.
    func permitsDocumentInput() -> Bool {
        let trusted = ["com.apple.TextEdit":"/System/Applications/TextEdit.app",
                       "com.apple.Preview":"/System/Applications/Preview.app"]
        guard let allowed = trusted[bundle], app.bundleURL?.standardizedFileURL.path == allowed,
              attribute(ax,"AXSubrole") as? String == "AXStandardWindow",
              let doc = attribute(ax,"AXDocument") as? String, URL(string:doc)?.isFileURL == true,
              let kids = attribute(ax,"AXChildren") as? [AXUIElement],
              !kids.contains(where:{ attribute($0,"AXRole") as? String == "AXSheet" })
              else { return false }
        return true
    }
    func action(_ e: AXUIElement) -> String? {
        guard let role = attribute(e,"AXRole") as? String, ["AXButton","AXTextField","AXTextArea"].contains(role),
              permitsDocumentInput(), contains(e), attribute(e,"AXEnabled") as? Bool == true else { return nil }
        // Reject sheets, dialogs, web areas and unknown containers, including
        // controls that moved into a modal ancestor after observation.
        var node = e
        for _ in 0..<32 {
            guard let p = attribute(node,"AXParent"), CFGetTypeID(p) == AXUIElementGetTypeID() else { return nil }
            if CFEqual(p,ax) {
                if buttons(e) { return "press_element" }
                guard ["AXTextField","AXTextArea"].contains(role) else { return nil }
                var sub: CFTypeRef?
                let err = AXUIElementCopyAttributeValue(e,"AXSubrole" as CFString,&sub)
                guard err == .attributeUnsupported || err == .noValue || (err == .success && sub as? String == "AXStandardTextField") else { return nil }
                var settable = DarwinBoolean(false)
                guard AXUIElementIsAttributeSettable(e,"AXValue" as CFString,&settable) == .success && settable.boolValue else { return nil }
                return "set_value"
            }
            node = p as! AXUIElement
            guard pidOf(node) == app.processIdentifier,
                  ["AXGroup","AXScrollArea","AXSplitGroup","AXToolbar"].contains(attribute(node,"AXRole") as? String ?? "") else { return nil }
        }
        return nil
    }
    func contains(_ e: AXUIElement) -> Bool {
        guard pidOf(e) == app.processIdentifier, let w = attribute(e,"AXWindow"),
              CFGetTypeID(w) == AXUIElementGetTypeID() else { return false }
        return CFEqual(w, ax)
    }
}
@available(macOS 14.0, *)
final class Session {
    var choices = [String:Target]()
    var target: Target?
    var observedAt: TimeInterval = 0
    var observation: String?
    var elements = [String:(AXUIElement,String)]()
    func reset() { choices.removeAll(); target = nil; observation = nil; elements.removeAll() }
    func run(_ q: Object) async throws -> Object {
        let op = q["op"] as? String
        if op == "revoke" { reset(); return ["ok":true] }
        try checkSession()
        if op == "choices" {
            reset()
            guard windowNumber != nil else { throw Denied("Exact window identity unavailable") }
            let content = try await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:false)
            var rows = [Object]()
            for w in content.windows where w.windowLayer == 0 {
                guard let owner = w.owningApplication, owner.processID != getppid(), owner.bundleIdentifier != "ai.metis.remoteclient", let app = NSRunningApplication(processIdentifier:owner.processID),
                      let launch = app.launchDate, let bundle = app.bundleIdentifier, bundle == owner.bundleIdentifier,
                      let windows = attribute(AXUIElementCreateApplication(owner.processID),"AXWindows") as? [AXUIElement] else { continue }
                let matches = windows.filter { number($0) == w.windowID && pidOf($0) == owner.processID }
                guard matches.count == 1, (attribute(matches[0],"AXMinimized") as? Bool) == false else { continue }
                let t = Target(sc:w,ax:matches[0],app:app,launch:launch,bundle:bundle)
                choices[t.generation] = t
                rows.append(["choice":t.generation,"application":owner.applicationName,"title":w.title ?? ""])
            }
            return ["choices":rows]
        }
        if op == "select" {
            let t = choices[q["choice"] as? String ?? ""]
            reset()
            guard let t else { throw Denied("Invalid local selection") }
            try t.valid(); target = t
            return ["grantId":t.generation]
        }
        guard let t = target, q["grantId"] as? String == t.generation else { throw Denied("No matching local grant") }
        try t.valid()
        if op == "probe" { return ["ok":true] }
        if op == "observe" {
            elements.removeAll(); observation = nil
            let filter = SCContentFilter(desktopIndependentWindow:t.sc)
            let config = SCStreamConfiguration()
            let r = filter.contentRect
            guard r.width > 0, r.height > 0 else { throw Denied("Window unavailable") }
            let scale = min(CGFloat(filter.pointPixelScale), 2048 / max(r.width, r.height))
            config.width = max(1,Int(r.width * scale)); config.height = max(1,Int(r.height * scale))
            config.showsCursor = false; config.ignoreShadowsSingleWindow = true
            let image = try await SCScreenshotManager.captureImage(contentFilter:filter,configuration:config)
            var queue = [t.ax], rows = [Object](), i = 0
            while i < queue.count {
                let e = queue[i]; i += 1
                if !CFEqual(e,t.ax) && !t.contains(e) { continue }
                if let action = t.action(e) {
                    let id = UUID().uuidString; elements[id] = (e,action)
                    rows.append(["elementId":id,"role":attribute(e,"AXRole") as? String ?? "", "label":attribute(e,"AXTitle") as? String ?? "", "actions":[action]])
                }
                if queue.count < 512, let kids = attribute(e,"AXChildren") as? [AXUIElement] {
                    queue.append(contentsOf:kids.prefix(512 - queue.count))
                }
            }
            try t.valid()
            guard let png = NSBitmapImageRep(cgImage:image).representation(using:.png,properties:[:]) else { throw Denied("Image encoding failed") }
            let obs = UUID().uuidString; observation = obs; observedAt = ProcessInfo.processInfo.systemUptime
            return ["grantId":t.generation,"observationId":obs,"elements":rows,"png":png.base64EncodedString(),"width":image.width,"height":image.height]
        }
        guard (op == "press" || op == "set_value"), ProcessInfo.processInfo.systemUptime - observedAt <= 30, let obs = observation, q["observationId"] as? String == obs,
              let (e,observedAction) = elements[q["elementId"] as? String ?? ""] else { throw Denied("Observe again or use a supported action") }
        observation = nil; elements.removeAll()
        try t.valid()
        guard observedAction == (op == "press" ? "press_element" : "set_value"),
              t.action(e) == observedAction else { throw Denied("Element no longer actionable in selected window") }
        if op == "set_value" {
            guard let text = q["text"] as? String, text.utf16.count <= 2000,
                  AXUIElementSetAttributeValue(e,"AXValue" as CFString,text as CFString) == .success else { throw Denied("Set value unavailable") }
        } else {
            guard AXUIElementPerformAction(e,"AXPress" as CFString) == .success else { throw Denied("Press unavailable") }
        }
        return ["ok":true]
    }
}
@main struct WindowHelper {
    static func main() async {
        guard #available(macOS 14.0, *) else { return }
        let session = Session()
        while let line = readLine() {
            let out: Object
            do {
                guard let q = try JSONSerialization.jsonObject(with:Data(line.utf8)) as? Object else { throw Denied("Invalid request") }
                out = try await session.run(q)
            } catch {
                session.reset()
                out = ["error":(error as? Denied)?.message ?? "Window operation unavailable"]
            }
            guard let bytes = try? JSONSerialization.data(withJSONObject:out) else { return }
            FileHandle.standardOutput.write(bytes); FileHandle.standardOutput.write(Data([10]))
        }
    }
}
