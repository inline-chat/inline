import AppKit
import Darwin
import Observation
import QuartzCore

// MARK: - Launch timeline

/// Launch milestones measured from process start, so the dev bar can show app load time whenever it is opened.
/// Recording is a dictionary write at three points during launch; nothing else runs unless the bar is visible.
enum LaunchTimeline {
  enum Milestone: Int, CaseIterable, Comparable {
    /// `applicationDidFinishLaunching` began.
    case didFinishLaunching
    /// The first main window's SwiftUI root appeared (loading, onboarding or main).
    case firstWindow
    /// The signed-in main UI (sidebar and chat) was installed for the first time.
    case mainUI

    var title: String {
      switch self {
      case .didFinishLaunching: String(localized: "Finish launching")
      case .firstWindow: String(localized: "First window")
      case .mainUI: String(localized: "Main UI")
      }
    }

    static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
  }

  @MainActor private(set) static var marks: [Milestone: TimeInterval] = [:]

  /// When the kernel started this process: covers dyld, static initializers and `main` before AppKit.
  static let processStart: Date? = {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0 else { return nil }
    let start = info.kp_proc.p_un.__p_starttime
    return Date(timeIntervalSince1970: TimeInterval(start.tv_sec) + TimeInterval(start.tv_usec) / 1_000_000)
  }()

  /// Records the first time a milestone is reached; later calls are ignored.
  @MainActor static func mark(_ milestone: Milestone) {
    guard marks[milestone] == nil, let processStart else { return }
    marks[milestone] = Date().timeIntervalSince(processStart)
  }

  /// The latest milestone reached so far, which is what "load" means in the bar.
  @MainActor static var latest: (Milestone, TimeInterval)? {
    marks.max { $0.key < $1.key }.map { ($0.key, $0.value) }
  }
}

// MARK: - Frames

/// Frame pacing for the window the bar lives in, from that window's display link.
///
/// The display link fires on the main run loop, so a late callback means the main thread was busy: the numbers
/// measure main-thread responsiveness at the display's rate, which is what scroll and typing jank feel like.
@MainActor @Observable
final class DevBarFrameMonitor {
  static let historyCount = 32

  private(set) var fps = 0
  private(set) var maxFPS = 60
  /// Longest frame in the last sample window, in milliseconds.
  private(set) var worstFrameMs: Double = 0
  /// Frames missed since the bar opened or since the last reset.
  private(set) var droppedFrames = 0
  /// Recent samples as a fraction of `maxFPS`, oldest first.
  private(set) var history: [Double] = []

  @ObservationIgnored private var lastTimestamp: CFTimeInterval = 0
  @ObservationIgnored private var sampleStart: CFTimeInterval = 0
  @ObservationIgnored private var sampleFrames = 0
  @ObservationIgnored private var sampleWorst: CFTimeInterval = 0
  private static let sampleInterval: CFTimeInterval = 0.5

  func resetDroppedFrames() {
    droppedFrames = 0
  }

  func stop() {
    lastTimestamp = 0
    sampleFrames = 0
  }

  func frame(_ link: CADisplayLink, screen: NSScreen?) {
    let now = link.timestamp
    let expected = max(link.duration, 1.0 / 240.0)
    guard lastTimestamp > 0 else {
      lastTimestamp = now
      sampleStart = now
      maxFPS = screen?.maximumFramesPerSecond ?? Int((1.0 / expected).rounded())
      return
    }

    let delta = now - lastTimestamp
    lastTimestamp = now
    sampleFrames += 1
    sampleWorst = max(sampleWorst, delta)
    // A frame 1.5× late or more skipped at least one vsync.
    if delta > expected * 1.5 {
      droppedFrames += Int((delta / expected).rounded()) - 1
    }

    let elapsed = now - sampleStart
    guard elapsed >= Self.sampleInterval else { return }

    if let screen { maxFPS = screen.maximumFramesPerSecond }
    fps = Int((Double(sampleFrames) / elapsed).rounded())
    worstFrameMs = sampleWorst * 1_000
    history.append(min(1, Double(fps) / Double(max(maxFPS, 1))))
    if history.count > Self.historyCount {
      history.removeFirst(history.count - Self.historyCount)
    }
    sampleStart = now
    sampleFrames = 0
    sampleWorst = 0
  }
}

// MARK: - Process

/// Memory footprint, CPU and thread count of this process, sampled once a second off the main thread.
@MainActor @Observable
final class DevBarProcessMonitor {
  struct Sample: Sendable {
    var footprintBytes: UInt64
    var cpuPercent: Double
    var threads: Int
  }

  private(set) var sample: Sample?

  @ObservationIgnored private var timer: DispatchSourceTimer?

  func start() {
    guard timer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
    timer.schedule(deadline: .now(), repeating: .seconds(1), leeway: .milliseconds(100))
    timer.setEventHandler { [weak self] in
      let sample = Self.read()
      Task { @MainActor [weak self] in
        self?.sample = sample
      }
    }
    timer.resume()
    self.timer = timer
  }

  func stop() {
    timer?.cancel()
    timer = nil
  }

  /// `phys_footprint` is the number Xcode's memory gauge and Activity Monitor's "Memory" column show.
  private nonisolated static func read() -> Sample {
    var vmInfo = task_vm_info_data_t()
    var vmCount = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let vmResult = withUnsafeMutablePointer(to: &vmInfo) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(vmCount)) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &vmCount)
      }
    }
    let footprint = vmResult == KERN_SUCCESS ? vmInfo.phys_footprint : 0

    var threadList: thread_act_array_t?
    var threadCount: mach_msg_type_number_t = 0
    var cpu = 0.0
    if task_threads(mach_task_self_, &threadList, &threadCount) == KERN_SUCCESS, let threadList {
      for index in 0 ..< Int(threadCount) {
        let thread = threadList[index]
        var info = thread_basic_info()
        var infoCount = mach_msg_type_number_t(THREAD_BASIC_INFO_COUNT)
        let result = withUnsafeMutablePointer(to: &info) {
          $0.withMemoryRebound(to: integer_t.self, capacity: Int(infoCount)) {
            thread_info(thread, thread_flavor_t(THREAD_BASIC_INFO), $0, &infoCount)
          }
        }
        if result == KERN_SUCCESS, info.flags & TH_FLAGS_IDLE == 0 {
          cpu += Double(info.cpu_usage) / Double(TH_USAGE_SCALE)
        }
        mach_port_deallocate(mach_task_self_, thread)
      }
      vm_deallocate(
        mach_task_self_,
        vm_address_t(UInt(bitPattern: threadList)),
        vm_size_t(Int(threadCount) * MemoryLayout<thread_t>.stride)
      )
    }

    return Sample(footprintBytes: footprint, cpuPercent: cpu * 100, threads: Int(threadCount))
  }
}

private let THREAD_BASIC_INFO_COUNT = MemoryLayout<thread_basic_info_data_t>.size / MemoryLayout<integer_t>.size
