import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

import '../config.dart';
import '../l10n.dart';

/// The logged-in driver, as the ERP's /driver-app routes return them.
class DriverProfile {
  const DriverProfile({required this.id, required this.driverId, required this.name, this.phone});

  final int id;
  final String driverId; // CGI-D001
  final String name;
  final String? phone;

  factory DriverProfile.fromJson(Map<String, dynamic> j) => DriverProfile(
    id: j['id'] as int,
    driverId: j['driver_id'] as String,
    name: j['name'] as String,
    phone: j['phone'] as String?,
  );

  Map<String, dynamic> toJson() => {'id': id, 'driver_id': driverId, 'name': name, 'phone': phone};
}

class DriverSession {
  const DriverSession({required this.token, required this.driver});

  final String token;
  final DriverProfile driver;
}

/// A login problem to show the driver, already in plain words.
class AuthProblem implements Exception {
  const AuthProblem(this.message);

  final String message;

  @override
  String toString() => message;
}

/// The 10-digit mobile number in what was typed (spaces, dashes, +91 and a
/// leading 0 ignored), or null. Same rule as the server's phone_key.
String? phoneKey(String raw) {
  var digits = raw.replaceAll(RegExp(r'\D'), '');
  if (digits.length == 12 && digits.startsWith('91')) digits = digits.substring(2);
  if (digits.length == 11 && digits.startsWith('0')) digits = digits.substring(1);
  return digits.length == 10 ? digits : null;
}

/// Where the login is kept between app starts.
abstract class SessionStore {
  Future<DriverSession?> read();
  Future<void> write(DriverSession session);
  Future<void> clear();
}

/// The phone's encrypted storage (Android Keystore).
class SecureSessionStore implements SessionStore {
  SecureSessionStore([FlutterSecureStorage? storage]) : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;
  static const _tokenKey = 'driver_token';
  static const _driverKey = 'driver_profile';

  @override
  Future<DriverSession?> read() async {
    try {
      final token = await _storage.read(key: _tokenKey);
      final driver = await _storage.read(key: _driverKey);
      if (token == null || driver == null) return null;
      return DriverSession(token: token, driver: DriverProfile.fromJson(jsonDecode(driver) as Map<String, dynamic>));
    } catch (_) {
      return null; // unreadable (e.g. app reinstalled): just log in again
    }
  }

  @override
  Future<void> write(DriverSession session) async {
    await _storage.write(key: _tokenKey, value: session.token);
    await _storage.write(key: _driverKey, value: jsonEncode(session.driver.toJson()));
  }

  @override
  Future<void> clear() async {
    await _storage.delete(key: _tokenKey);
    await _storage.delete(key: _driverKey);
  }
}

/// Kept in memory only (tests).
class MemorySessionStore implements SessionStore {
  DriverSession? session;

  @override
  Future<DriverSession?> read() async => session;

  @override
  Future<void> write(DriverSession s) async => session = s;

  @override
  Future<void> clear() async => session = null;
}

abstract class AuthService {
  /// The saved login, if it's still good. Null means show the login page.
  Future<DriverSession?> restore();

  /// Throws [AuthProblem] with a message for the driver.
  Future<DriverSession> login(String phone, String password);

  Future<void> logout(DriverSession session);
}

/// The one for this build, picked by USE_BACKEND in env.json.
AuthService buildAuthService() => kUseBackend ? BackendAuthService() : DemoAuthService();

/// Logs in against the ERP backend (/driver-app/*).
class BackendAuthService implements AuthService {
  BackendAuthService({http.Client? client, SessionStore? store, String? baseUrl})
    : _client = client ?? http.Client(),
      _store = store ?? SecureSessionStore(),
      _base = (baseUrl ?? kApiBaseUrl).replaceAll(RegExp(r'/+$'), '');

  final http.Client _client;
  final SessionStore _store;
  final String _base;
  static const _timeout = Duration(seconds: 20);

  Uri _url(String path) => Uri.parse('$_base/driver-app$path');

  Map<String, String> _auth(String token) => {'Authorization': 'Bearer $token'};

  @override
  Future<DriverSession?> restore() async {
    final saved = await _store.read();
    if (saved == null) return null;
    try {
      final me = await _client.get(_url('/me'), headers: _auth(saved.token)).timeout(_timeout);
      if (me.statusCode == 401) {
        await _store.clear(); // logged out, password changed or removed by the office
        return null;
      }
      if (me.statusCode != 200) return saved;
      var session = DriverSession(
        token: saved.token,
        driver: DriverProfile.fromJson(jsonDecode(me.body) as Map<String, dynamic>),
      );
      // Renew, so a driver who opens the app at least once a month stays logged in.
      final renewed = await _client.post(_url('/refresh'), headers: _auth(saved.token)).timeout(_timeout);
      if (renewed.statusCode == 200) {
        final token = (jsonDecode(renewed.body) as Map<String, dynamic>)['access_token'] as String;
        session = DriverSession(token: token, driver: session.driver);
      }
      await _store.write(session);
      return session;
    } on Exception {
      return saved; // no signal: keep the driver in; the server checks again next time
    }
  }

  @override
  Future<DriverSession> login(String phone, String password) async {
    final http.Response res;
    try {
      res = await _client
          .post(
            _url('/login'),
            headers: {'Content-Type': 'application/json'},
            body: jsonEncode({'phone': phone, 'password': password}),
          )
          .timeout(_timeout);
    } on TimeoutException {
      throw AuthProblem(tr("The server is taking too long. Please try again."));
    } on SocketException {
      throw AuthProblem(tr("Can't reach the server. Check your internet and try again."));
    } on http.ClientException {
      throw AuthProblem(tr("Can't reach the server. Check your internet and try again."));
    }
    if (res.statusCode == 200) {
      final body = jsonDecode(res.body) as Map<String, dynamic>;
      final session = DriverSession(
        token: body['access_token'] as String,
        driver: DriverProfile.fromJson(body['driver'] as Map<String, dynamic>),
      );
      await _store.write(session);
      return session;
    }
    if (res.statusCode == 401 || res.statusCode == 429) {
      throw AuthProblem(_detail(res) ?? tr('Wrong phone number or password'));
    }
    throw AuthProblem(tr('Something went wrong on the server ({code}). Please try again.', {'code': res.statusCode}));
  }

  @override
  Future<void> logout(DriverSession session) async {
    await _store.clear();
    try {
      await _client.post(_url('/logout'), headers: _auth(session.token)).timeout(_timeout);
    } on Exception {
      // Logged out on the phone anyway; the token runs out on its own.
    }
  }

  static String? _detail(http.Response res) {
    try {
      final detail = (jsonDecode(res.body) as Map<String, dynamic>)['detail'];
      return detail is String ? trServer(detail) : null;
    } catch (_) {
      return null;
    }
  }
}

/// USE_BACKEND=false: any 10-digit phone number and any password log in as a
/// demo driver, and nothing leaves the phone.
class DemoAuthService implements AuthService {
  DemoAuthService({SessionStore? store}) : _store = store ?? SecureSessionStore();

  final SessionStore _store;

  @override
  Future<DriverSession?> restore() => _store.read();

  @override
  Future<DriverSession> login(String phone, String password) async {
    final session = DriverSession(
      token: 'demo',
      driver: DriverProfile(id: 0, driverId: 'CGI-D001', name: 'Demo Driver', phone: phoneKey(phone)),
    );
    await _store.write(session);
    return session;
  }

  @override
  Future<void> logout(DriverSession session) => _store.clear();
}
