/// The app's on/off switch for the ERP backend, read when the app is built:
///
///   flutter run --dart-define-from-file=env.json
///
/// env.json:
///   USE_BACKEND   true  = log in and work against the ERP backend
///                 false = demo mode: any phone number + password logs in,
///                         and everything stays on the phone (the default)
///   API_BASE_URL  the ERP backend. http://10.0.2.2:8000 is the laptop's
///                 backend as seen from the Android emulator.
library;

const bool kUseBackend = bool.fromEnvironment('USE_BACKEND');

const String kApiBaseUrl = String.fromEnvironment('API_BASE_URL', defaultValue: 'http://10.0.2.2:8000');
