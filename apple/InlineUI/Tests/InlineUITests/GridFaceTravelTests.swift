import InlineProtocol
import Testing

@testable import InlineUI

@MainActor
@Suite("Grid face travel")
struct GridFaceTravelTests {
  @Test("Only people who changed rooms travel")
  func tellsTravellersFromArrivals() {
    let travel = GridFaceTravel()
    #expect(travel.travellers(in: grid([101: [1, 2], 102: [3]]), slots: 5).isEmpty)
    // 1 changes rooms while 4 arrives from nowhere.
    #expect(travel.travellers(in: grid([101: [2], 102: [3, 1, 4]]), slots: 5) == [1])
    // Drawing the same layout again doesn't end the trip early.
    #expect(travel.travellers(in: grid([101: [2], 102: [3, 1, 4]]), slots: 5) == [1])
    #expect(travel.travellers(in: grid([101: [2], 102: [3, 4]]), slots: 5).isEmpty)
    // Coming back after leaving is an arrival.
    #expect(travel.travellers(in: grid([101: [2, 1], 102: [3, 4]]), slots: 5).isEmpty)
  }

  @Test("Looking at another space moves nobody")
  func otherSpace() {
    let travel = GridFaceTravel()
    _ = travel.travellers(in: grid([101: [1, 2]]), slots: 5)
    #expect(travel.travellers(in: grid([201: [1, 2]], spaceID: 901), slots: 5).isEmpty)
    #expect(travel.travellers(in: grid([101: [1], 102: [2]]), slots: 5).isEmpty)
  }

  @Test("Someone out of sight under +N arrives instead of travelling")
  func hiddenFaceArrives() {
    let travel = GridFaceTravel()
    #expect(travel.travellers(in: grid([101: [1, 2, 3, 4, 5, 6], 102: []]), slots: 5).isEmpty)
    // 6 was hidden; 2 was in view.
    let next = grid([101: [1, 3, 4, 5], 102: [2, 6]])
    #expect(travel.travellers(in: next, slots: 5) == [2])
    #expect(next.rooms[1].isReceiving([2]))
    #expect(!next.rooms[0].isReceiving([2]))
  }

  private func grid(_ rooms: [Int64: [Int64]], spaceID: Int64 = 900) -> InlineProtocol.Grid {
    InlineProtocol.Grid.with { grid in
      grid.spaceID = spaceID
      grid.rooms = rooms.sorted { $0.key < $1.key }.map { id, people in
        GridRoom.with { room in
          room.id = id
          room.avatars = people.map { person in GridAvatar.with { $0.user.id = person } }
        }
      }
    }
  }
}
