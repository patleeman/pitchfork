import XCTest
@testable import PitchforkMobile

final class WikiTreeBuilderTests: XCTestCase {
    private func entry(_ path: String, title: String = "", summary: String = "") -> WikiTreeEntry {
        WikiTreeEntry(path: path, title: title, summary: summary)
    }

    private func findNode(in nodes: [WikiTreeNode], key: String) -> WikiTreeNode? {
        for node in nodes {
            if node.key == key { return node }
            if let hit = findNode(in: node.children, key: key) { return hit }
        }
        return nil
    }

    private var realShapes: [WikiTreeEntry] {
        [
            entry("/root.md", title: "Operating Root"),
            entry("/monologue/notes.md", title: "Monologue Notes"),
            entry("/monologue/roster.md", title: "Monologue Roster"),
            entry("/domains/doctrine.md", title: "Doctrine"),
            entry("/domains/hosts.md", title: "Hosts"),
            entry("/domains/hosts/node-a.md", title: "Build Server"),
            entry("/domains/hosts/node-b.md", title: "Home NAS"),
            entry("/domains/design/index.md", title: "Design Domain"),
            entry("/domains/design/anti-slop.md", title: "Anti-AI-Slop Catalog"),
            entry("/domains/design/visual-craft.md", title: "Visual Craft & Copy"),
            entry("/domains/design-ref/copywriting.md", title: "Copywriting"),
            entry("/projects/pitchfork/index.md", title: "Pitchfork"),
            entry("/projects/pitchfork/desktop.md", title: "Pitchfork Desktop"),
            entry("/projects/pitchfork/mobile.md", title: "Pitchfork Mobile"),
            entry("/projects/demo-app/index.md", title: "Demo App"),
            entry("/skills/a/b/c/deep.md", title: "Deep"),
        ]
    }

    func testOrdersRootFirstThenMonologueThenFoldersThenFiles() {
        let entries = [
            entry("/skills/design.md", title: "Design Skill"),
            entry("/domains/doctrine.md", title: "Doctrine"),
            entry("/notes.md", title: "Notes"),
            entry("/projects/demo/index.md", title: "Demo"),
            entry("/monologue/notes.md", title: "Monologue Notes"),
            entry("/root.md", title: "Operating Root"),
            entry("/about.md", title: "About"),
        ]
        let tree = WikiTreeBuilder.build(from: entries)
        XCTAssertEqual(tree.map(\.key), [
            "/root.md",
            "/monologue",
            "/domains",
            "/projects",
            "/skills",
            "/about.md",
            "/notes.md",
        ])
    }

    func testBuildsNestedSubfoldersAndAccurateDescendantCounts() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        guard let domains = findNode(in: tree, key: "/domains") else {
            return XCTFail("Expected /domains folder")
        }
        XCTAssertEqual(domains.kind, .folder)
        XCTAssertEqual(domains.name, "Domains")
        XCTAssertEqual(domains.children.map(\.key), [
            "/domains/design",
            "/domains/design-ref",
            "/domains/hosts",
            "/domains/doctrine.md",
        ])
        XCTAssertEqual(domains.descendantCount, 8)

        guard let designRef = findNode(in: tree, key: "/domains/design-ref") else {
            return XCTFail("Expected /domains/design-ref folder")
        }
        XCTAssertEqual(designRef.name, "Design Ref")
        XCTAssertNil(designRef.pagePath)
        XCTAssertEqual(designRef.descendantCount, 1)
    }

    func testMergesSiblingOverviewIntoFolderWithoutDuplicating() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        guard let hosts = findNode(in: tree, key: "/domains/hosts") else {
            return XCTFail("Expected /domains/hosts folder")
        }
        XCTAssertEqual(hosts.kind, .folder)
        XCTAssertEqual(hosts.pagePath, "/domains/hosts.md")
        XCTAssertEqual(hosts.name, "Hosts")
        XCTAssertEqual(hosts.children.map(\.key), [
            "/domains/hosts/node-a.md",
            "/domains/hosts/node-b.md",
        ])
        XCTAssertEqual(hosts.descendantCount, 2)
        XCTAssertNil(findNode(in: tree, key: "/domains/hosts.md"))
    }

    func testKeepsSiblingAsChildWhenFolderAlsoHasIndex() {
        let tree = WikiTreeBuilder.build(from: [
            entry("/domains/both.md", title: "Both Overview"),
            entry("/domains/both/index.md", title: "Both Index"),
            entry("/domains/both/child.md", title: "Child Page"),
        ])
        guard let both = findNode(in: tree, key: "/domains/both") else {
            return XCTFail("Expected /domains/both folder")
        }
        XCTAssertEqual(both.pagePath, "/domains/both/index.md")
        XCTAssertEqual(both.name, "Both Index")
        XCTAssertEqual(both.children.map(\.key), [
            "/domains/both.md",
            "/domains/both/child.md",
        ])
        XCTAssertEqual(both.descendantCount, 2)
        XCTAssertEqual(WikiTreeBuilder.ancestorFolderKeys(in: tree, for: "/domains/both.md"), [
            "/domains",
            "/domains/both",
        ])
    }

    func testMultiFileIndexFolderUsesOverviewWithoutDuplicatingIndex() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        guard let design = findNode(in: tree, key: "/domains/design") else {
            return XCTFail("Expected /domains/design folder")
        }
        XCTAssertEqual(design.kind, .folder)
        XCTAssertEqual(design.pagePath, "/domains/design/index.md")
        XCTAssertEqual(design.name, "Design Domain")
        XCTAssertEqual(design.children.map(\.key), [
            "/domains/design/anti-slop.md",
            "/domains/design/visual-craft.md",
        ])
        XCTAssertEqual(design.descendantCount, 2)
    }

    func testSingleFileIndexFolderStaysLeafRow() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        guard let demo = findNode(in: tree, key: "/projects/demo-app/index.md") else {
            return XCTFail("Expected single-file index leaf row")
        }
        XCTAssertEqual(demo.kind, .file)
        XCTAssertEqual(demo.path, "/projects/demo-app/index.md")
        XCTAssertEqual(demo.name, "Demo App")
        XCTAssertNil(findNode(in: tree, key: "/projects/demo-app"))
    }

    func testArbitraryDepthNestingAndHumanizedFallbacks() {
        let tree = WikiTreeBuilder.build(from: [
            entry("/skills/no-title/nested-dir/file-name.md"),
        ])
        let skills = findNode(in: tree, key: "/skills")
        let noTitle = findNode(in: tree, key: "/skills/no-title")
        let nestedDir = findNode(in: tree, key: "/skills/no-title/nested-dir")
        let file = findNode(in: tree, key: "/skills/no-title/nested-dir/file-name.md")
        XCTAssertEqual(skills?.name, "Skills")
        XCTAssertEqual(noTitle?.name, "No Title")
        XCTAssertEqual(nestedDir?.name, "Nested Dir")
        XCTAssertEqual(file?.name, "File Name")
        XCTAssertFalse(file?.name.contains(".md") ?? true)
        XCTAssertFalse(nestedDir?.name.contains("/") ?? true)
    }

    func testFilterPrunesTreeAndPreservesHierarchy() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        let filtered = WikiTreeBuilder.filter(tree, query: "node-a")
        XCTAssertEqual(filtered.map(\.key), ["/domains"])
        guard let hosts = findNode(in: filtered, key: "/domains/hosts") else {
            return XCTFail("Expected /domains/hosts in filtered tree")
        }
        XCTAssertEqual(hosts.children.map(\.key), ["/domains/hosts/node-a.md"])
        XCTAssertNil(findNode(in: filtered, key: "/domains/design"))
        XCTAssertNil(findNode(in: filtered, key: "/projects"))
    }

    func testFilterMatchesFolderTitleAndKeepsWholeSubtree() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        let filtered = WikiTreeBuilder.filter(tree, query: "design domain")
        guard let design = findNode(in: filtered, key: "/domains/design") else {
            return XCTFail("Expected /domains/design folder match")
        }
        XCTAssertEqual(design.children.count, 2)
    }

    func testResolveExpansionAutoExpandsFilteredBranchesWithoutMutatingSaved() {
        let saved: Set<String> = ["/domains"]
        let resolvedFiltering = WikiTreeBuilder.resolveExpansion(
            filtering: true,
            filteredFolderKeys: ["/domains", "/domains/design-ref"],
            searchCollapsed: ["/domains/design-ref"],
            expandedFolders: saved
        )
        XCTAssertEqual(resolvedFiltering, Set(["/domains"]))
        XCTAssertEqual(saved, Set(["/domains"]))

        let resolvedAllOpen = WikiTreeBuilder.resolveExpansion(
            filtering: true,
            filteredFolderKeys: ["/domains", "/domains/design-ref"],
            searchCollapsed: [],
            expandedFolders: saved
        )
        XCTAssertEqual(resolvedAllOpen, Set(["/domains", "/domains/design-ref"]))

        let resolvedIdle = WikiTreeBuilder.resolveExpansion(
            filtering: false,
            filteredFolderKeys: [],
            searchCollapsed: ["/domains"],
            expandedFolders: saved
        )
        XCTAssertEqual(resolvedIdle, saved)
    }

    func testCullFlagsBubbleUpToAllAncestorFolders() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        let flagged = WikiTreeBuilder.cullFlaggedKeys(
            in: tree,
            flaggedPaths: ["/domains/design-ref/copywriting.md"]
        )
        XCTAssertEqual(flagged, Set([
            "/domains/design-ref/copywriting.md",
            "/domains/design-ref",
            "/domains",
        ]))
    }

    func testFlattenRespectsExpansionAndDepth() {
        let tree = WikiTreeBuilder.build(from: realShapes)
        let collapsed = WikiTreeBuilder.flatten(tree, expandedFolders: [])
        XCTAssertEqual(collapsed.map(\.node.key), [
            "/root.md",
            "/monologue",
            "/domains",
            "/projects",
            "/skills",
        ])

        let expanded = WikiTreeBuilder.flatten(tree, expandedFolders: ["/domains", "/domains/hosts"])
        let hostsRow = expanded.first(where: { $0.node.key == "/domains/hosts" })
        let nodeARow = expanded.first(where: { $0.node.key == "/domains/hosts/node-a.md" })
        XCTAssertEqual(hostsRow?.depth, 1)
        XCTAssertEqual(hostsRow?.isExpanded, true)
        XCTAssertEqual(nodeARow?.depth, 2)
    }

    @MainActor
    func testCoordinatorTracksNestedFolderKeysAndTogglesAll() {
        let nav = DuoNavigationCoordinator()
        let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: realShapes)
        XCTAssertEqual(allFolders, Set([
            "/monologue",
            "/domains",
            "/domains/design",
            "/domains/design-ref",
            "/domains/hosts",
            "/projects",
            "/projects/pitchfork",
            "/skills",
            "/skills/a",
            "/skills/a/b",
            "/skills/a/b/c",
        ]))
        XCTAssertFalse(nav.wikiAllExpanded)

        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertTrue(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, allFolders)

        // Collapsing a single nested subfolder clears wikiAllExpanded.
        nav.toggleWikiFolder("/domains/design-ref", allFolders: allFolders)
        XCTAssertFalse(nav.wikiAllExpanded)
        XCTAssertFalse(nav.wikiExpandedFolders.contains("/domains/design-ref"))

        // Opening that folder overview re-expands it and restores wikiAllExpanded.
        nav.expandWikiFolder("/domains/design-ref", allFolders: allFolders)
        XCTAssertTrue(nav.wikiAllExpanded)

        // Folding via rail collapses every folder & subfolder cleanly.
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertFalse(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, Set(["root"]))
    }

    func testNormalizesDuplicateLeadingTrailingAndDotSlashesWithoutLooping() {
        let entries = [
            entry("///root.md", title: "Operating Root"),
            entry("/domains//design/./page.md", title: "Design Page"),
            entry("domains/design///page.md", title: "Design Page Updated"),
            entry("/domains/./hosts//../node-a.md", title: "Node A"),
            entry("////", title: "Ignored Empty"),
        ]
        let tree = WikiTreeBuilder.build(from: entries)
        XCTAssertEqual(tree.map(\.key), ["/root.md", "/domains"])
        guard let design = findNode(in: tree, key: "/domains/design") else {
            return XCTFail("Expected normalized /domains/design folder")
        }
        XCTAssertEqual(design.children.map(\.key), ["/domains/design/page.md"])
        XCTAssertEqual(design.children.first?.entry?.title, "Design Page Updated")
        XCTAssertEqual(WikiTreeBuilder.ancestorFolderKeys(in: tree, for: "/domains//design//page.md"), [
            "/domains",
            "/domains/design",
        ])
        XCTAssertNotNil(findNode(in: tree, key: "/domains/hosts/node-a.md"))
    }

    func testBuildTopSectionsPreservesCollapsedSingleIndexMonologueOrdering() {
        let tree = WikiTreeBuilder.build(from: [
            entry("/root.md", title: "Operating Root"),
            entry("/monologue/index.md", title: "Monologue"),
            entry("/domains/doctrine.md", title: "Doctrine"),
            entry("/projects/pitchfork/index.md", title: "Pitchfork"),
            entry("/about.md", title: "About"),
            entry("/notes.md", title: "Notes"),
        ])
        XCTAssertEqual(tree.map(\.key), [
            "/root.md",
            "/monologue/index.md",
            "/domains",
            "/projects",
            "/about.md",
            "/notes.md",
        ])
        let sections = WikiTreeBuilder.buildTopSections(from: tree)
        XCTAssertEqual(sections.map(\.id), [
            "file:/root.md",
            "files:/monologue/index.md",
            "folder:/domains",
            "folder:/projects",
            "files:/about.md",
        ])
    }

    @MainActor
    func testToggleWikiTreeExpandedNoOpsWhileSearchingAndOnEmptyFolders() {
        let nav = DuoNavigationCoordinator()
        let allFolders: Set<String> = ["/domains", "/domains/design"]

        // Empty folder set never flips wikiAllExpanded to true.
        nav.toggleWikiTreeExpanded(allFolders: [])
        XCTAssertFalse(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, Set(["root"]))

        // Save pre-search expansion state, enter search, attempt rail toggle.
        nav.toggleWikiFolder("/domains", allFolders: allFolders)
        XCTAssertEqual(nav.wikiExpandedFolders, Set(["root", "/domains"]))
        nav.wikiSearchOpen = true
        nav.wikiSearchText = "design"
        XCTAssertTrue(nav.isWikiFiltering)
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertEqual(nav.wikiExpandedFolders, Set(["root", "/domains"]))
        XCTAssertFalse(nav.wikiAllExpanded)

        // Clearing search leaves saved state untouched and re-enables rail toggle.
        nav.wikiSearchText = ""
        XCTAssertFalse(nav.isWikiFiltering)
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertTrue(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, allFolders)
    }

    @MainActor
    func testResetWikiNavigationStateClearsPerServerState() {
        let nav = DuoNavigationCoordinator()
        nav.wikiPath = [.wikiNode(entry("/domains/design/index.md", title: "Design"))]
        nav.wikiSearchOpen = true
        nav.wikiSearchText = "anti-slop"
        nav.wikiAllExpanded = true
        nav.wikiExpandedFolders = ["/domains", "/domains/design"]
        nav.wikiCullAuditing = true
        nav.registerBackAction(on: .wiki, label: "Close search", rootOnly: true) {}

        nav.resetWikiNavigationState()
        XCTAssertTrue(nav.wikiPath.isEmpty)
        XCTAssertFalse(nav.wikiSearchOpen)
        XCTAssertEqual(nav.wikiSearchText, "")
        XCTAssertFalse(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, Set(["root"]))
        XCTAssertFalse(nav.wikiCullAuditing)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 0)
    }

    @MainActor
    func testWikiSearchPostureSyncBookToFoldedMidSearch() {
        let nav = DuoNavigationCoordinator()
        let allFolders: Set<String> = ["/domains", "/domains/design"]
        var closedCount = 0
        let firstViewClose: @MainActor () -> Void = {
            nav.wikiSearchOpen = false
            nav.wikiSearchText = ""
        }
        let recreatedViewClose: @MainActor () -> Void = {
            closedCount += 1
            nav.wikiSearchOpen = false
            nav.wikiSearchText = ""
        }

        // Start in book posture with inline search text (wikiSearchOpen is false).
        nav.wikiSearchText = "design"
        nav.syncWikiSearchForPosture(isFolded: false, onCloseSearch: firstViewClose)
        XCTAssertTrue(nav.isWikiFiltering)
        XCTAssertFalse(nav.wikiSearchOpen)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 0)

        // Folding mid-search recreates WikiView: reveals bar, registers single close back action,
        // and replaces closure cleanly when called again from a recreated instance.
        nav.syncWikiSearchForPosture(isFolded: true, onCloseSearch: firstViewClose)
        nav.syncWikiSearchForPosture(isFolded: true, onCloseSearch: recreatedViewClose)
        XCTAssertTrue(nav.wikiSearchOpen)
        XCTAssertTrue(nav.isWikiFiltering)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 1)
        XCTAssertEqual(nav.backLabel(on: .wiki), "Close search")

        // Tree/Fold stays disabled while filtering.
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertFalse(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, Set(["root"]))

        // Tapping folded Back invokes the recreated view's closure, closes search, and re-enables Tree/Fold.
        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertEqual(closedCount, 1)
        nav.syncWikiSearchForPosture(isFolded: true, onCloseSearch: recreatedViewClose)
        XCTAssertFalse(nav.wikiSearchOpen)
        XCTAssertFalse(nav.isWikiFiltering)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 0)
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertTrue(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, allFolders)
    }

    @MainActor
    func testWikiSearchPostureSyncFoldedToBookToFoldedRoundTrip() {
        let nav = DuoNavigationCoordinator()
        let allFolders: Set<String> = ["/domains", "/domains/design"]
        let viewOneClose: @MainActor () -> Void = {
            nav.wikiSearchOpen = false
            nav.wikiSearchText = ""
        }
        var viewThreeClosed = false
        let viewTwoClose: @MainActor () -> Void = {
            nav.wikiSearchOpen = false
            nav.wikiSearchText = ""
        }
        let viewThreeClose: @MainActor () -> Void = {
            viewThreeClosed = true
            nav.wikiSearchOpen = false
            nav.wikiSearchText = ""
        }

        // View 1 starts searching in folded posture.
        nav.wikiSearchOpen = true
        nav.wikiSearchText = "hosts"
        nav.syncWikiSearchForPosture(isFolded: true, onCloseSearch: viewOneClose)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 1)

        // Recreated View 2 mounts in book posture: unregisters View 1's back action using shared ID.
        nav.syncWikiSearchForPosture(isFolded: false, onCloseSearch: viewTwoClose)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 0)
        XCTAssertTrue(nav.isWikiFiltering)
        XCTAssertEqual(nav.wikiSearchText, "hosts")
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertFalse(nav.wikiAllExpanded)

        // Recreated View 3 mounts back in folded posture: re-opens bar with exactly 1 back action.
        nav.wikiSearchOpen = false
        nav.syncWikiSearchForPosture(isFolded: true, onCloseSearch: viewThreeClose)
        nav.syncWikiSearchForPosture(isFolded: true, onCloseSearch: viewThreeClose)
        XCTAssertTrue(nav.wikiSearchOpen)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 1)
        XCTAssertEqual(nav.backLabel(on: .wiki), "Close search")
        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertTrue(viewThreeClosed)
        XCTAssertEqual(nav.overlayDepth(for: .wiki), 0)
    }

    #if DEBUG || targetEnvironment(simulator)
    func testStressFixturesExposeNestedAndSingleIndexShapes() {
        let tree = WikiTreeBuilder.build(from: StressFixtures.wikiEntries)
        XCTAssertEqual(tree.first?.key, "/root.md")
        XCTAssertEqual(tree.dropFirst().first?.key, "/monologue")
        XCTAssertNotNil(findNode(in: tree, key: "/domains/design"))
        XCTAssertNotNil(findNode(in: tree, key: "/domains/design-ref"))
        XCTAssertEqual(findNode(in: tree, key: "/domains/hosts")?.pagePath, "/domains/hosts.md")
        XCTAssertEqual(findNode(in: tree, key: "/projects/pitchfork")?.pagePath, "/projects/pitchfork/index.md")
        XCTAssertEqual(findNode(in: tree, key: "/projects/demo-gateway/index.md")?.kind, .file)
        XCTAssertNil(findNode(in: tree, key: "/projects/demo-gateway"))
        XCTAssertNotNil(findNode(in: tree, key: "/skills/deep/a/b"))
        let flagged = WikiTreeBuilder.cullFlaggedKeys(
            in: tree,
            flaggedPaths: Set(StressFixtures.wikiCullBatches.flatMap { $0.proposals.map(\.path) })
        )
        XCTAssertTrue(flagged.contains("/domains"))
        XCTAssertTrue(flagged.contains("/domains/design-ref"))
        XCTAssertTrue(flagged.contains("/skills"))
    }
    #endif
}
