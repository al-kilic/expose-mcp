// On-device image content classification using Apple Vision (macOS only, fully local).
// Usage:
//   vision-labels [--min-conf 0.2] [--max-labels 15] [--stdin] [path ...]
//   vision-labels --check
// Reads cached 384px JPEG thumbnail paths (via args or newline-separated stdin)
// and prints one JSON object per line:
//   {"path":"/path/to/thumb.jpg","labels":[["mountain",0.9412],["sky",0.8123]]}

import CoreGraphics
import Foundation
import ImageIO
import Vision

func round4(_ value: Float) -> Double {
    return (Double(value) * 10000.0).rounded() / 10000.0
}

func emitJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

func parseArgs() -> (check: Bool, useStdin: Bool, minConf: Float, maxLabels: Int, paths: [String]) {
    var check = false
    var useStdin = false
    var minConf: Float = 0.2
    var maxLabels = 15
    var paths: [String] = []

    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    while i < args.count {
        let arg = args[i]
        if arg == "--check" {
            check = true
        } else if arg == "--stdin" {
            useStdin = true
        } else if arg == "--min-conf", i + 1 < args.count {
            i += 1
            if let v = Float(args[i]), v >= 0.0, v <= 1.0 {
                minConf = v
            }
        } else if arg == "--max-labels", i + 1 < args.count {
            i += 1
            if let v = Int(args[i]), v >= 1, v <= 100 {
                maxLabels = v
            }
        } else if !arg.hasPrefix("--") {
            paths.append(arg)
        }
        i += 1
    }

    if paths.isEmpty && !check {
        useStdin = true
    }

    return (check, useStdin, minConf, maxLabels, paths)
}

func classifyImage(path: String, minConf: Float, maxLabels: Int) -> [String: Any] {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        return ["path": path, "labels": [] as [[Any]], "error": "unreadable"]
    }

    let request = VNClassifyImageRequest()
    let handler = VNImageRequestHandler(cgImage: img, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return ["path": path, "labels": [] as [[Any]], "error": "\(error)"]
    }

    let observations = (request.results ?? [])
        .filter { $0.confidence >= minConf }
        .sorted { $0.confidence > $1.confidence }
        .prefix(maxLabels)

    let labels: [[Any]] = observations.map { obs in
        [obs.identifier.lowercased(), round4(obs.confidence)]
    }
    return ["path": path, "labels": labels]
}

let cfg = parseArgs()

if cfg.check {
    emitJson(["ok": true, "framework": "Apple Vision"])
    exit(0)
}

var inputPaths = cfg.paths
if cfg.useStdin {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            inputPaths.append(trimmed)
        }
    }
}

for path in inputPaths {
    autoreleasepool {
        let result = classifyImage(path: path, minConf: cfg.minConf, maxLabels: cfg.maxLabels)
        emitJson(result)
    }
}
