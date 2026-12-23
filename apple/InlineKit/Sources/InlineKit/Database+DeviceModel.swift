import Foundation

#if os(iOS)
/// The iPhone model the database last opened on.
///
/// UserDefaults come back with a backup, so another model here later means the app moved to another phone.
/// Saved now, so a later release can tell a restore onto a new phone from this phone's keychain reading
/// empty. Nothing reads it yet.
enum DatabaseDeviceModel {
  static let key = "databaseDeviceModel"

  static func current() -> String? {
    var info = utsname()
    guard uname(&info) == 0 else { return nil }
    return withUnsafeBytes(of: &info.machine) { bytes in
      String(bytes: bytes.prefix { $0 != 0 }, encoding: .utf8)
    }
  }

  static func saved() -> String? {
    UserDefaults.standard.string(forKey: key)
  }

  /// Called after every successful open.
  static func save() {
    guard let model = current(), saved() != model else { return }
    UserDefaults.standard.set(model, forKey: key)
  }
}
#endif
