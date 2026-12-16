/// Mirror the viewer's 64 full shapes in wire order. An ID-only reference never refreshes its place.
struct CursorShapeCache {
    private let capacity = 64
    private var ids: [UInt32] = []

    mutating func message(for shape: CursorShape) -> [UInt8] {
        if ids.contains(shape.id) {
            return Wire.cursorShapeMessage(id: shape.id, w: 0, h: 0, hotX: 0, hotY: 0, rgba: nil)
        }
        if ids.count == capacity { ids.removeFirst() }
        ids.append(shape.id)
        return Wire.cursorShapeMessage(id: shape.id, w: shape.width, h: shape.height, hotX: shape.hotX, hotY: shape.hotY, rgba: shape.rgba)
    }
}
