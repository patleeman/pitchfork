import Foundation

/// Generic, `Sendable` LRU cache with optional item-count and byte-cost limits.
///
/// The subscript getter reads without mutating so SwiftUI views can query cached values
/// safely during `body` evaluation. Use `value(forKey:)` when you want a read to promote
/// the entry to most-recently-used.
public struct BoundedCache<Key: Hashable & Sendable, Value: Sendable>: Sendable {
    public let maxCount: Int
    public let maxCost: Int?
    private let costProvider: (@Sendable (Value) -> Int)?

    private var storage: [Key: Value] = [:]
    private var costs: [Key: Int] = [:]
    /// Ordered from least-recently-used (index 0) to most-recently-used (last).
    private var order: [Key] = []
    private var currentCost: Int = 0

    public init(
        maxCount: Int,
        maxCost: Int? = nil,
        costProvider: (@Sendable (Value) -> Int)? = nil
    ) {
        precondition(maxCount >= 0, "BoundedCache.maxCount must be non-negative")
        if let maxCost {
            precondition(maxCost >= 0, "BoundedCache.maxCost must be non-negative")
        }
        self.maxCount = maxCount
        self.maxCost = maxCost
        self.costProvider = costProvider
    }

    public var count: Int { storage.count }
    public var isEmpty: Bool { storage.isEmpty }
    public var totalCost: Int { currentCost }

    /// Keys ordered from least-recently-used to most-recently-used.
    public var keys: [Key] { order }

    public var values: Dictionary<Key, Value>.Values { storage.values }

    /// Non-mutating lookup suitable for SwiftUI `body` reads.
    public subscript(key: Key) -> Value? {
        get { storage[key] }
        set {
            if let newValue {
                setValue(newValue, forKey: key)
            } else {
                removeValue(forKey: key)
            }
        }
    }

    /// Reads a cached value and marks it as most-recently-used on hit.
    public mutating func value(forKey key: Key) -> Value? {
        guard let value = storage[key] else { return nil }
        promote(key)
        return value
    }

    /// Inserts or replaces `value` for `key`, promoting it and evicting oldest entries
    /// until both `maxCount` and `maxCost` constraints are satisfied.
    public mutating func setValue(_ value: Value, forKey key: Key, cost explicitCost: Int? = nil) {
        let computedCost = max(0, explicitCost ?? costProvider?(value) ?? 0)

        if let maxCost, computedCost > maxCost {
            removeValue(forKey: key)
            return
        }
        guard maxCount > 0 else {
            removeAll()
            return
        }

        if let oldCost = costs[key] {
            currentCost -= oldCost
        }
        storage[key] = value
        costs[key] = computedCost
        currentCost += computedCost
        promote(key)
        evictIfNeeded()
    }

    @discardableResult
    public mutating func removeValue(forKey key: Key) -> Value? {
        guard let removed = storage.removeValue(forKey: key) else { return nil }
        if let oldCost = costs.removeValue(forKey: key) {
            currentCost -= oldCost
        }
        if let idx = order.firstIndex(of: key) {
            order.remove(at: idx)
        }
        return removed
    }

    /// Removes every entry matching `predicate` and returns the number evicted.
    @discardableResult
    public mutating func remove(where predicate: (Key, Value) -> Bool) -> Int {
        var removedCount = 0
        var survivingOrder: [Key] = []
        survivingOrder.reserveCapacity(order.count)

        for key in order {
            guard let value = storage[key] else { continue }
            if predicate(key, value) {
                storage.removeValue(forKey: key)
                if let oldCost = costs.removeValue(forKey: key) {
                    currentCost -= oldCost
                }
                removedCount += 1
            } else {
                survivingOrder.append(key)
            }
        }
        order = survivingOrder
        return removedCount
    }

    public mutating func removeAll() {
        storage.removeAll()
        costs.removeAll()
        order.removeAll()
        currentCost = 0
    }

    private mutating func promote(_ key: Key) {
        if let idx = order.firstIndex(of: key) {
            if idx != order.count - 1 {
                order.remove(at: idx)
                order.append(key)
            }
        } else {
            order.append(key)
        }
    }

    private mutating func evictIfNeeded() {
        while !order.isEmpty && (storage.count > maxCount || (maxCost.map { currentCost > $0 } ?? false)) {
            let oldest = order.removeFirst()
            storage.removeValue(forKey: oldest)
            if let oldCost = costs.removeValue(forKey: oldest) {
                currentCost -= oldCost
            }
        }
    }
}
