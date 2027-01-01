import Foundation

/// Pure nested Wiki folder/file node matching Desktop `apps/desktop/src/lib/wiki-tree.ts`.
public struct WikiTreeNode: Identifiable, Equatable, Hashable, Sendable {
    public enum Kind: String, Sendable, Equatable, Hashable {
        case file
        case folder
    }

    public var id: String { key }
    /// Stable identity: canonical file path for `.file`, canonical folder path (e.g. `/domains/design`) for `.folder`.
    public let key: String
    public let kind: Kind
    /// Humanized display label (overview page title when present, else humanized segment).
    public let name: String
    /// File nodes: canonical wiki path opened on tap.
    public let path: String?
    /// Folder nodes: backing overview page (`index.md` or absorbed sibling `<folder>.md`).
    public let pagePath: String?
    /// Folder nodes: canonical folder path used as expansion state key.
    public let dirPath: String?
    /// Backing entry for `.file` nodes or folder overview pages.
    public let entry: WikiTreeEntry?
    public let children: [WikiTreeNode]
    /// Lowercased search haystack (path, name, title, and summary).
    public let searchText: String

    public init(
        key: String,
        kind: Kind,
        name: String,
        path: String? = nil,
        pagePath: String? = nil,
        dirPath: String? = nil,
        entry: WikiTreeEntry? = nil,
        children: [WikiTreeNode] = [],
        searchText: String
    ) {
        self.key = key
        self.kind = kind
        self.name = name
        self.path = path
        self.pagePath = pagePath
        self.dirPath = dirPath
        self.entry = entry
        self.children = children
        self.searchText = searchText
    }

    /// Count of openable descendant pages beneath this node (excludes this folder's own `pagePath`).
    public var descendantCount: Int {
        children.reduce(0) { total, child in
            switch child.kind {
            case .file:
                return total + 1
            case .folder:
                return total + (child.pagePath != nil ? 1 : 0) + child.descendantCount
            }
        }
    }
}

/// Flattened visible row produced from a `WikiTreeNode` forest and an expansion set.
public struct FlatWikiTreeRow: Identifiable, Equatable, Sendable {
    public var id: String { node.key }
    public let node: WikiTreeNode
    public let depth: Int
    public let isExpanded: Bool

    public init(node: WikiTreeNode, depth: Int, isExpanded: Bool) {
        self.node = node
        self.depth = depth
        self.isExpanded = isExpanded
    }
}

/// Top-level grouped section preserving exact `WikiTreeBuilder.build(from:)` ordering.
public enum WikiTopLevelSection: Identifiable, Equatable, Sendable {
    case singleFile(WikiTreeNode)
    case folder(WikiTreeNode)
    case files([WikiTreeNode])

    public var id: String {
        switch self {
        case .singleFile(let node): return "file:\(node.key)"
        case .folder(let node): return "folder:\(node.key)"
        case .files(let nodes): return "files:\(nodes.first?.key ?? "")"
        }
    }
}

/// Pure, Foundation-only tree builder matching Desktop Wiki taxonomy semantics.
///
/// Rules:
/// - Duplicate, leading, trailing, and dot path segments are normalized before grouping.
/// - `/root.md` stays pinned first at the top level.
/// - Top-level `monologue` sorts ahead of other top-level folders; folders sort before files alphabetically.
/// - A folder containing only `index.md` (with no sibling `<folder>.md`) stays a single leaf row
///   in its folder's sorted slot (e.g., collapsed `/monologue/index.md` stays ahead of `/domains`).
/// - A folder with `index.md` plus children becomes expandable with `pagePath` pointing at `index.md`
///   and does not duplicate `index.md` among its children.
/// - A sibling `<folder>.md` next to `<folder>/` merges into the folder row as `pagePath`. When both
///   `index.md` and `<folder>.md` exist, `index.md` owns `pagePath` and `<folder>.md` remains a child.
/// - Nesting works at arbitrary depth, keyed by canonical folder path (e.g. `/domains/design`).
public enum WikiTreeBuilder {
    /// Splits a raw wiki path into clean non-empty segments, collapsing repeated slashes and dropping `.` / `..`.
    public static func normalizedSegments(of path: String) -> [String] {
        path.split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)
            .filter { !$0.isEmpty && $0 != "." && $0 != ".." }
    }

    /// Returns a canonical leading-slash path (or `""` when no valid segments remain).
    public static func canonicalPath(_ path: String) -> String {
        let parts = normalizedSegments(of: path)
        return parts.isEmpty ? "" : "/\(parts.joined(separator: "/"))"
    }

    /// Builds the nested Wiki forest from a flat list of `WikiTreeEntry` items.
    public static func build(from entries: [WikiTreeEntry]) -> [WikiTreeNode] {
        var entriesByPath: [String: WikiTreeEntry] = [:]
        var orderedCanonicalPaths: [String] = []

        for entry in entries {
            let parts = normalizedSegments(of: entry.path)
            guard !parts.isEmpty else { continue }
            let canonical = "/\(parts.joined(separator: "/"))"
            if entriesByPath[canonical] == nil {
                orderedCanonicalPaths.append(canonical)
            }
            entriesByPath[canonical] = entry
        }

        let items: [NormalizedItem] = orderedCanonicalPaths.compactMap { canonical in
            guard let entry = entriesByPath[canonical] else { return nil }
            let parts = normalizedSegments(of: canonical)
            guard !parts.isEmpty else { return nil }
            return NormalizedItem(canonicalPath: canonical, remaining: parts[...], entry: entry)
        }

        return buildNodes(dirPath: "", items: items, entriesByPath: entriesByPath)
    }

    /// Groups top-level forest nodes into display sections without reordering nodes relative to each other.
    ///
    /// `/root.md` gets its own standalone section, each folder gets its own section, and consecutive
    /// non-root files (including collapsed single-index leaves like `/monologue/index.md` or trailing
    /// root-level files) stay strictly in place.
    public static func buildTopSections(from forest: [WikiTreeNode]) -> [WikiTopLevelSection] {
        var sections: [WikiTopLevelSection] = []
        var pendingFiles: [WikiTreeNode] = []

        func flushFiles() {
            guard !pendingFiles.isEmpty else { return }
            sections.append(.files(pendingFiles))
            pendingFiles.removeAll()
        }

        for node in forest {
            switch node.kind {
            case .folder:
                flushFiles()
                sections.append(.folder(node))
            case .file:
                if node.path == "/root.md" {
                    flushFiles()
                    sections.append(.singleFile(node))
                } else {
                    pendingFiles.append(node)
                }
            }
        }
        flushFiles()
        return sections
    }

    /// Prunes a forest to nodes matching `query`. A matching node keeps its whole subtree;
    /// otherwise a folder survives only when at least one descendant matches.
    public static func filter(_ nodes: [WikiTreeNode], query: String) -> [WikiTreeNode] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return nodes }

        var out: [WikiTreeNode] = []
        for node in nodes {
            if node.searchText.contains(q) {
                out.append(node)
                continue
            }
            if node.kind == .folder {
                let matchingChildren = filter(node.children, query: q)
                if !matchingChildren.isEmpty {
                    out.append(
                        WikiTreeNode(
                            key: node.key,
                            kind: .folder,
                            name: node.name,
                            path: node.path,
                            pagePath: node.pagePath,
                            dirPath: node.dirPath,
                            entry: node.entry,
                            children: matchingChildren,
                            searchText: node.searchText
                        )
                    )
                }
            }
        }
        return out
    }

    /// Collects every canonical folder `dirPath` key in the forest (excludes files and single-index leaves).
    public static func collectFolderKeys(in nodes: [WikiTreeNode]) -> Set<String> {
        var keys = Set<String>()
        func walk(_ list: [WikiTreeNode]) {
            for node in list {
                guard node.kind == .folder, let dirPath = node.dirPath else { continue }
                keys.insert(dirPath)
                walk(node.children)
            }
        }
        walk(nodes)
        return keys
    }

    /// Returns enclosing folder `dirPath` keys (shallowest first) for `targetPath`, walking the built tree.
    public static func ancestorFolderKeys(in nodes: [WikiTreeNode], for targetPath: String) -> [String] {
        let normalizedTarget = canonicalPath(targetPath)
        guard !normalizedTarget.isEmpty else { return [] }

        func walk(_ list: [WikiTreeNode], ancestors: [String]) -> [String]? {
            for node in list {
                if node.kind == .file {
                    if node.path == normalizedTarget { return ancestors }
                    continue
                }
                if node.pagePath == normalizedTarget, let dirPath = node.dirPath {
                    return ancestors + [dirPath]
                }
                if let dirPath = node.dirPath,
                   let hit = walk(node.children, ancestors: ancestors + [dirPath]) {
                    return hit
                }
            }
            return nil
        }
        return walk(nodes, ancestors: []) ?? []
    }

    /// Bubbles pending cull-batch flags from individual pages up to every enclosing folder key.
    public static func cullFlaggedKeys(in nodes: [WikiTreeNode], flaggedPaths: Set<String>) -> Set<String> {
        let normalized = Set(flaggedPaths.map(canonicalPath).filter { !$0.isEmpty })
        var keys = normalized
        for flagged in normalized {
            for ancestor in ancestorFolderKeys(in: nodes, for: flagged) {
                keys.insert(ancestor)
            }
        }
        return keys
    }

    /// Resolves render-time folder expansion without mutating saved state while searching.
    public static func resolveExpansion(
        filtering: Bool,
        filteredFolderKeys: Set<String>,
        searchCollapsed: Set<String>,
        expandedFolders: Set<String>
    ) -> Set<String> {
        guard filtering else { return expandedFolders }
        return filteredFolderKeys.subtracting(searchCollapsed)
    }

    /// Flattens a forest into visible rows respecting `expandedFolders`.
    public static func flatten(
        _ nodes: [WikiTreeNode],
        expandedFolders: Set<String>,
        startingDepth: Int = 0
    ) -> [FlatWikiTreeRow] {
        var rows: [FlatWikiTreeRow] = []
        func walk(_ list: [WikiTreeNode], depth: Int) {
            for node in list {
                if node.kind == .folder {
                    let key = node.dirPath ?? node.key
                    let isExpanded = expandedFolders.contains(key)
                    rows.append(FlatWikiTreeRow(node: node, depth: depth, isExpanded: isExpanded))
                    if isExpanded {
                        walk(node.children, depth: depth + 1)
                    }
                } else {
                    rows.append(FlatWikiTreeRow(node: node, depth: depth, isExpanded: false))
                }
            }
        }
        walk(nodes, depth: startingDepth)
        return rows
    }

    // MARK: - Private Builders

    private struct NormalizedItem {
        let canonicalPath: String
        let remaining: ArraySlice<String>
        let entry: WikiTreeEntry
    }

    private static func joinDir(parent: String, name: String) -> String {
        parent.isEmpty ? "/\(name)" : "\(parent)/\(name)"
    }

    private static func compareNames(_ lhs: String, _ rhs: String) -> Bool {
        let result = lhs.compare(rhs, options: [.caseInsensitive, .diacriticInsensitive])
        if result == .orderedSame {
            return lhs < rhs
        }
        return result == .orderedAscending
    }

    private static func makeFileNode(
        canonicalPath: String,
        entry: WikiTreeEntry,
        entriesByPath: [String: WikiTreeEntry]
    ) -> WikiTreeNode {
        let displayName = WikiDisplayHelpers.displayName(for: canonicalPath, entriesByPath: entriesByPath)
        return WikiTreeNode(
            key: canonicalPath,
            kind: .file,
            name: displayName,
            path: canonicalPath,
            entry: entry,
            searchText: "\(canonicalPath) \(displayName) \(entry.title) \(entry.summary)".lowercased()
        )
    }

    private static func folderDisplayName(segment: String, pageEntry: WikiTreeEntry?) -> String {
        if let title = pageEntry?.title.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        return WikiDisplayHelpers.humanizeSegment(segment)
    }

    /// Recursively builds nodes from pre-normalized segment slices. Each recursive step drops exactly
    /// one leading segment (`remaining.dropFirst()`), guaranteeing strict termination on all inputs.
    private static func buildNodes(
        dirPath: String,
        items: [NormalizedItem],
        entriesByPath: [String: WikiTreeEntry]
    ) -> [WikiTreeNode] {
        var files: [String: NormalizedItem] = [:]
        var subdirs: [String: [NormalizedItem]] = [:]

        for item in items {
            guard let head = item.remaining.first else { continue }
            let tail = item.remaining.dropFirst()
            if tail.isEmpty {
                files[head] = item
            } else {
                subdirs[head, default: []].append(
                    NormalizedItem(canonicalPath: item.canonicalPath, remaining: tail, entry: item.entry)
                )
            }
        }

        var nodes: [WikiTreeNode] = []

        // Pin `/root.md` first at the top level.
        if dirPath.isEmpty, let rootItem = files.removeValue(forKey: "root.md") {
            nodes.append(
                makeFileNode(
                    canonicalPath: rootItem.canonicalPath,
                    entry: rootItem.entry,
                    entriesByPath: entriesByPath
                )
            )
        }

        // Folders first: `monologue` leads top-level folders, then alphabetical.
        let orderedSubdirs = subdirs.keys.sorted { lhs, rhs in
            if dirPath.isEmpty {
                if lhs == "monologue" && rhs != "monologue" { return true }
                if rhs == "monologue" && lhs != "monologue" { return false }
            }
            return compareNames(lhs, rhs)
        }

        for name in orderedSubdirs {
            guard let childItems = subdirs[name] else { continue }
            let folderPath = joinDir(parent: dirPath, name: name)
            let indexItem = childItems.first { item in
                item.remaining.count == 1 && item.remaining.first?.lowercased() == "index.md"
            }
            let siblingItem = files["\(name).md"]
            let contentItems = indexItem.map { idx in
                childItems.filter { $0.canonicalPath != idx.canonicalPath }
            } ?? childItems

            // Single-file `index.md` folder stays a flat leaf row in its folder's sorted slot.
            if let indexItem, contentItems.isEmpty, siblingItem == nil {
                nodes.append(
                    makeFileNode(
                        canonicalPath: indexItem.canonicalPath,
                        entry: indexItem.entry,
                        entriesByPath: entriesByPath
                    )
                )
                continue
            }

            // `index.md` takes precedence as `pagePath`. A sibling `<folder>.md` is absorbed
            // into `pagePath` only when no `index.md` exists; otherwise it stays a child page.
            let pageItem = indexItem ?? siblingItem
            var childNodes = buildNodes(
                dirPath: folderPath,
                items: indexItem != nil ? contentItems : childItems,
                entriesByPath: entriesByPath
            )
            if indexItem != nil, let siblingItem {
                childNodes.append(
                    makeFileNode(
                        canonicalPath: siblingItem.canonicalPath,
                        entry: siblingItem.entry,
                        entriesByPath: entriesByPath
                    )
                )
                childNodes.sort { compareNames($0.key, $1.key) }
            }
            if siblingItem != nil {
                files.removeValue(forKey: "\(name).md")
            }

            let displayName = folderDisplayName(segment: name, pageEntry: pageItem?.entry)
            let searchParts = [
                folderPath,
                name,
                WikiDisplayHelpers.humanizeSegment(name),
                displayName,
                pageItem?.entry.title ?? "",
                pageItem?.entry.summary ?? "",
            ]
            nodes.append(
                WikiTreeNode(
                    key: folderPath,
                    kind: .folder,
                    name: displayName,
                    pagePath: pageItem?.canonicalPath,
                    dirPath: folderPath,
                    entry: pageItem?.entry,
                    children: childNodes,
                    searchText: searchParts.joined(separator: " ").lowercased()
                )
            )
        }

        // Remaining files sorted alphabetically after folders.
        for fileName in files.keys.sorted(by: compareNames) {
            if let fileItem = files[fileName] {
                nodes.append(
                    makeFileNode(
                        canonicalPath: fileItem.canonicalPath,
                        entry: fileItem.entry,
                        entriesByPath: entriesByPath
                    )
                )
            }
        }

        return nodes
    }
}
