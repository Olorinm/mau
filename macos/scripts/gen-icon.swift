import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count == 2 else {
    fputs("Usage: gen-icon.swift <output-iconset-dir>\n", stderr)
    exit(1)
}

let iconsetDir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: iconsetDir, withIntermediateDirectories: true)

// Exact geometry from docs/images/mau.svg (1024x1024)
let catRects: [(CGFloat, CGFloat, CGFloat, CGFloat)] = [
    (240.395, 241.461, 69.136, 39.834),
    (240.395, 281.295, 39.506, 222.407),
    (207.473, 500.382, 39.506, 102.905),
    (279.901, 281.295, 59.259, 39.834),
    (319.407, 321.129, 59.259, 39.834),
    (358.914, 360.963, 59.259, 39.834),
    (398.420, 400.797, 217.284, 39.834),
    (589.366, 380.880, 65.844, 59.751),
    (622.288, 360.963, 59.259, 39.834),
    (648.626, 321.129, 65.844, 39.834),
    (681.547, 281.295, 65.844, 39.834),
    (711.177, 241.461, 69.136, 39.834),
    (744.099, 281.295, 39.506, 222.407),
    (777.021, 500.382, 39.506, 102.905),
    (372.082, 553.494, 42.798, 116.183),
    (609.119, 553.494, 42.798, 116.183),
    (161.383, 649.759, 98.765, 33.195),
    (263.440, 682.954, 42.798, 36.515),
    (174.551, 722.788, 88.889, 33.195),
    (757.267, 646.440, 102.058, 36.515),
    (714.469, 686.274, 39.506, 33.195),
    (757.267, 722.788, 88.889, 33.195),
]

func renderIcon(pixels: Int, to fileURL: URL) throws {
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: pixels,
        pixelsHigh: pixels,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else {
        throw NSError(domain: "MauIcon", code: 1)
    }

    NSGraphicsContext.saveGraphicsState()
    let ctx = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = ctx
    let cg = ctx.cgContext
    let s = CGFloat(pixels) / 1024.0

    cg.translateBy(x: 0, y: CGFloat(pixels))
    cg.scaleBy(x: s, y: -s)

    let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let tilePath = CGPath(roundedRect: tileRect, cornerWidth: 185, cornerHeight: 185, transform: nil)
    cg.setFillColor(red: 0x20 / 255.0, green: 0x24 / 255.0, blue: 0x24 / 255.0, alpha: 1.0)
    cg.addPath(tilePath)
    cg.fillPath()

    cg.setFillColor(red: 0xFB / 255.0, green: 0xFB / 255.0, blue: 0xFA / 255.0, alpha: 1.0)
    for (x, y, w, h) in catRects {
        cg.fill(CGRect(x: x, y: y, width: w, height: h))
    }

    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "MauIcon", code: 2)
    }
    try png.write(to: fileURL)
}

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, px) in specs {
    try renderIcon(pixels: px, to: iconsetDir.appendingPathComponent(name))
}
