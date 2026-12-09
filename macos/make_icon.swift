#!/usr/bin/env swift
import AppKit
import Foundation

let output = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon_1024.png"
let size: CGFloat = 1024

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: Int(size),
    pixelsHigh: Int(size),
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
) else {
    fputs("cannot create bitmap\n", stderr)
    exit(1)
}

NSGraphicsContext.saveGraphicsState()
guard let context = NSGraphicsContext(bitmapImageRep: rep) else {
    fputs("cannot create context\n", stderr)
    exit(1)
}
NSGraphicsContext.current = context
context.imageInterpolation = .high

let canvas = NSRect(x: 0, y: 0, width: size, height: size)
let background = NSBezierPath(roundedRect: canvas.insetBy(dx: 12, dy: 12), xRadius: 218, yRadius: 218)
NSGradient(colors: [
    NSColor(calibratedRed: 0.10, green: 0.14, blue: 0.22, alpha: 1),
    NSColor(calibratedRed: 0.04, green: 0.06, blue: 0.11, alpha: 1),
])!.draw(in: background, angle: -90)

// A soft top highlight makes the icon feel less flat on a dock.
let highlight = NSBezierPath(roundedRect: canvas.insetBy(dx: 12, dy: 12), xRadius: 218, yRadius: 218)
NSColor(calibratedWhite: 1, alpha: 0.045).setFill()
highlight.fill()

let orange = NSColor(calibratedRed: 0.98, green: 0.66, blue: 0.16, alpha: 1)
let cyan = NSColor(calibratedRed: 0.20, green: 0.78, blue: 0.92, alpha: 1)

func stroke(_ path: NSBezierPath, color: NSColor, width: CGFloat) {
    path.lineWidth = width
    path.lineCapStyle = .round
    path.lineJoinStyle = .round
    color.setStroke()
    path.stroke()
}

let main = NSBezierPath()
main.move(to: NSPoint(x: 330, y: 760))
main.line(to: NSPoint(x: 330, y: 270))
stroke(main, color: orange, width: 62)

let branch = NSBezierPath()
branch.move(to: NSPoint(x: 330, y: 520))
branch.curve(
    to: NSPoint(x: 690, y: 650),
    controlPoint1: NSPoint(x: 500, y: 520),
    controlPoint2: NSPoint(x: 520, y: 650)
)
stroke(branch, color: cyan, width: 62)

func node(_ point: NSPoint, color: NSColor) {
    let outer = NSBezierPath(ovalIn: NSRect(x: point.x - 78, y: point.y - 78, width: 156, height: 156))
    NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.15, alpha: 1).setFill()
    outer.fill()
    let ring = NSBezierPath(ovalIn: NSRect(x: point.x - 62, y: point.y - 62, width: 124, height: 124))
    ring.lineWidth = 28
    color.setStroke()
    ring.stroke()
    let core = NSBezierPath(ovalIn: NSRect(x: point.x - 26, y: point.y - 26, width: 52, height: 52))
    color.setFill()
    core.fill()
}

node(NSPoint(x: 330, y: 760), color: orange)
node(NSPoint(x: 330, y: 270), color: orange)
node(NSPoint(x: 690, y: 650), color: cyan)

NSGraphicsContext.restoreGraphicsState()

guard let png = rep.representation(using: .png, properties: [:]) else {
    fputs("cannot encode png\n", stderr)
    exit(1)
}
try png.write(to: URL(fileURLWithPath: output))
print(output)
