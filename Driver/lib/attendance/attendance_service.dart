/// How the app reads and marks today's attendance (the Dashboard card).
///
/// Since 2026-12-21 On Trip, On Halt, On Workshop and Leave go straight to the
/// ERP's Driver Attendance (/driver-app/attendance/today). On Halt only while a
/// trip is under way; the ERP counts it on that trip. The selfie and location
/// go with the mark and show as "Proof" on Driver Attendance. The card shows
/// them whatever the status is now; after the app is closed it gets the selfie
/// back from the server. If the office changes the day, the card says so.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;

import '../config.dart';
import '../l10n.dart';
import 'attendance_models.dart';

/// A mark that couldn't be read or saved, in words for the driver.
class AttendanceProblem implements Exception {
  const AttendanceProblem(this.message);
  final String message;
  @override
  String toString() => message;
}

abstract class AttendanceService {
  /// Today's record for [driverId]; "Not Marked" when there's none yet.
  Future<DriverAttendance> today(String driverId);

  /// Marks [driverId] for today with [status] (with the selfie at [photoPath]
  /// and where they were, [location]) and returns the saved record.
  Future<DriverAttendance> mark(String driverId, AttendanceStatus status, {String? photoPath, MarkLocation? location});
}

/// Keeps attendance in memory only, for building and testing the card
/// before the server side exists. Lost when the app closes.
class LocalAttendanceService implements AttendanceService {
  LocalAttendanceService({DateTime Function()? clock}) : _clock = clock ?? DateTime.now;

  final DateTime Function() _clock;
  final Map<String, DriverAttendance> _records = {};

  String _key(String driverId, DateTime day) => '$driverId|${day.year}-${day.month}-${day.day}';

  @override
  Future<DriverAttendance> today(String driverId) async {
    final now = _clock();
    return _records[_key(driverId, now)] ?? DriverAttendance.empty(driverId, now);
  }

  @override
  Future<DriverAttendance> mark(
    String driverId,
    AttendanceStatus status, {
    String? photoPath,
    MarkLocation? location,
  }) async {
    final now = _clock();
    final saved = DriverAttendance.empty(driverId, now).copyWith(
      status: status,
      checkInTime: '${now.hour.toString().padLeft(2, '0')}:${now.minute.toString().padLeft(2, '0')}',
      markedAt: now,
      photoPath: photoPath,
      latitude: location?.latitude,
      longitude: location?.longitude,
      accuracyMeters: location?.accuracyMeters,
    );
    _records[_key(driverId, now)] = saved;
    return saved;
  }
}

/// The marks the ERP takes from the app.
const Set<AttendanceStatus> kSentToOffice = {
  AttendanceStatus.onTrip,
  AttendanceStatus.onHalt,
  AttendanceStatus.onWorkshop,
  AttendanceStatus.leave,
};

/// Today's mark from the ERP, where the app's marks are sent. The selfie and
/// the location are kept in memory.
class BackendAttendanceService implements AttendanceService {
  BackendAttendanceService({required this.token, http.Client? client, String? baseUrl, DateTime Function()? clock})
    : _client = client ?? http.Client(),
      _base = (baseUrl ?? kApiBaseUrl).replaceAll(RegExp(r'/+$'), ''),
      _local = LocalAttendanceService(clock: clock);

  final String token;
  final http.Client _client;
  final String _base;
  final LocalAttendanceService _local; // the selfie and location

  Future<http.Response> _send(Future<http.Response> Function(Uri, Map<String, String>) call) async {
    try {
      return await call(Uri.parse('$_base/driver-app/attendance/today'), {
        'Authorization': 'Bearer $token',
      }).timeout(const Duration(seconds: 20));
    } on TimeoutException {
      throw AttendanceProblem(tr('The server is taking too long. Please try again.'));
    } on Exception {
      throw AttendanceProblem(tr("Can't reach the server. Check your internet."));
    }
  }

  AttendanceProblem _problem(http.Response res) {
    if (res.statusCode == 401) return AttendanceProblem(tr('Please log in again.'));
    try {
      final d = (jsonDecode(res.body) as Map<String, dynamic>)['detail'];
      if (d is String) return AttendanceProblem(trServer(d));
    } catch (_) {}
    return AttendanceProblem(tr("Couldn't mark attendance. Please try again."));
  }

  Future<DriverAttendance> _fromServer(String driverId, Map<String, dynamic> j, DriverAttendance mine) async {
    final status = AttendanceStatus.fromServer(j['status'] as String?);
    final day = DateTime.parse(j['date'] as String);
    final server = DriverAttendance.empty(driverId, day).copyWith(
      status: status,
      checkInTime: j['check_in_time'] as String?,
      markedAt: j['marked_at'] == null ? null : DateTime.parse(j['marked_at'] as String),
      tripUnderWay: j['trip_under_way'] as bool? ?? false,
      changedByOffice: j['changed_by_office'] as bool? ?? false,
    );
    // The selfie and map taken on this phone today stay on the card, whatever
    // the status is now (the office may have changed it).
    if (mine.photoPath != null) {
      return server.copyWith(
        photoPath: mine.photoPath,
        latitude: mine.latitude,
        longitude: mine.longitude,
        accuracyMeters: mine.accuracyMeters,
      );
    }
    // Not on this phone (the app was closed since): the server keeps it.
    if (j['has_photo'] == true) {
      final path = await _serverSelfie(driverId, day);
      if (path != null) {
        return server.copyWith(
          photoPath: path,
          latitude: (j['latitude'] as num?)?.toDouble(),
          longitude: (j['longitude'] as num?)?.toDouble(),
          accuracyMeters: (j['accuracy_m'] as num?)?.toDouble(),
        );
      }
    }
    return server;
  }

  /// Today's selfie from the server, saved once in the phone's temp folder.
  /// Null if it can't be fetched (the card then shows no photo).
  Future<String?> _serverSelfie(String driverId, DateTime day) async {
    final safe = driverId.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
    final file = File('${Directory.systemTemp.path}/selfie_${safe}_${day.year}-${day.month}-${day.day}.jpg');
    try {
      if (await file.exists() && await file.length() > 0) return file.path;
      final res = await _client
          .get(Uri.parse('$_base/driver-app/attendance/today/photo'), headers: {'Authorization': 'Bearer $token'})
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200 || res.bodyBytes.isEmpty) return null;
      await file.writeAsBytes(res.bodyBytes, flush: true);
      return file.path;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<DriverAttendance> today(String driverId) async {
    final mine = await _local.today(driverId);
    final res = await _send((u, h) => _client.get(u, headers: h));
    if (res.statusCode != 200) throw _problem(res);
    return await _fromServer(driverId, jsonDecode(res.body) as Map<String, dynamic>, mine);
  }

  @override
  Future<DriverAttendance> mark(
    String driverId,
    AttendanceStatus status, {
    String? photoPath,
    MarkLocation? location,
  }) async {
    if (!kSentToOffice.contains(status)) {
      return _local.mark(driverId, status, photoPath: photoPath, location: location);
    }
    final http.Response res;
    try {
      final req = http.MultipartRequest('POST', Uri.parse('$_base/driver-app/attendance/today'))
        ..headers['Authorization'] = 'Bearer $token'
        ..fields['status'] = status.serverValue;
      if (location != null) {
        req.fields['latitude'] = location.latitude.toString();
        req.fields['longitude'] = location.longitude.toString();
        if (location.accuracyMeters != null) req.fields['accuracy'] = location.accuracyMeters.toString();
      }
      if (photoPath != null && status != AttendanceStatus.leave) {
        req.files.add(await http.MultipartFile.fromPath('photo', photoPath));
      }
      res = await http.Response.fromStream(await _client.send(req).timeout(const Duration(seconds: 60)));
    } on TimeoutException {
      throw AttendanceProblem(tr('The server is taking too long. Please try again.'));
    } on Exception {
      throw AttendanceProblem(tr("Can't reach the server. Check your internet."));
    }
    if (res.statusCode != 201) throw _problem(res);
    final mine = await _local.mark(driverId, status, photoPath: photoPath, location: location);
    return await _fromServer(driverId, jsonDecode(res.body) as Map<String, dynamic>, mine);
  }
}
