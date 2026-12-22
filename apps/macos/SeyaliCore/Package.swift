// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "SeyaliCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "SeyaliCore", targets: ["SeyaliCore"])
    ],
    targets: [
        .target(name: "SeyaliCore"),
        .testTarget(
            name: "SeyaliCoreTests",
            dependencies: ["SeyaliCore"],
            resources: [.copy("Fixtures")]
        )
    ],
    swiftLanguageVersions: [.v5]
)
