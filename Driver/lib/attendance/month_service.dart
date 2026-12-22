import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../config.dart';
import '../l10n.dart';

/// One month of the office's attendance marks for the driver (read-only).
class AttendanceMonth {
  const AttendanceMonth({required this.year, required this.month, this.days = const {}, this.holidays = const {}});

  final int year;
  final int month;

  /// Day of month -> status as the office marked it ("On Trip", "Leave" ...).
  final Map<int, String> days;

  /// Day of month -> holiday name.
  final Map<int, String> holidays;

  factory AttendanceMonth.fromJson(Map<String, dynamic> j) {
    final parts = (j['month'] as String).split('-');
    return AttendanceMonth(
      year: int.parse(parts[0]),
      month: int.parse(parts[1]),
      days: {
        for (final d in j['days'] as List)
          DateTime.parse((d as Map<String, dynamic>)['date'] as String).day: d['status'] as String,
      },
      holidays: {
        for (final h in j['holidays'] as List)
          DateTime.parse((h as Map<String, dynamic>)['date'] as String).day: h['name'] as String,
      },
    );
  }
}

class MonthProblem implements Exception {
  const MonthProblem(this.message, {this.loggedOut = false});

  final String message;
  final bool loggedOut;

  @override
  String toString() => message;
}

abstract class MonthAttendanceService {
  Future<AttendanceMonth> month(int year, int month);
}

class BackendMonthAttendanceService implements MonthAttendanceService {
  BackendMonthAttendanceService({required this.token, http.Client? client, String? baseUrl})
    : _client = client ?? http.Client(),
      _base = (baseUrl ?? kApiBaseUrl).replaceAll(RegExp(r'/+$'), '');

  final String token;
  final http.Client _client;
  final String _base;

  @override
  Future<AttendanceMonth> month(int year, int month) async {
    final m = '${year.toString().padLeft(4, '0')}-${month.toString().padLeft(2, '0')}';
    final http.Response res;
    try {
      res = await _client
          .get(Uri.parse('$_base/driver-app/attendance?month=$m'), headers: {'Authorization': 'Bearer $token'})
          .timeout(const Duration(seconds: 20));
    } on TimeoutException {
      throw MonthProblem(tr('The server is taking too long. Please try again.'));
    } on Exception {
      throw MonthProblem(tr("Can't reach the server. Check your internet."));
    }
    if (res.statusCode == 401) throw MonthProblem(tr('Please log in again.'), loggedOut: true);
    if (res.statusCode != 200) {
      String? detail;
      try {
        final d = (jsonDecode(res.body) as Map<String, dynamic>)['detail'];
        if (d is String) detail = trServer(d);
      } catch (_) {}
      throw MonthProblem(detail ?? tr("Couldn't load your attendance ({code}).", {'code': res.statusCode}));
    }
    return AttendanceMonth.fromJson(jsonDecode(res.body) as Map<String, dynamic>);
  }
}

/// USE_BACKEND=false: a sample month.
class DemoMonthAttendanceService implements MonthAttendanceService {
  const DemoMonthAttendanceService();

  @override
  Future<AttendanceMonth> month(int year, int month) async {
    final now = DateTime.now();
    final lastDay = (year == now.year && month == now.month) ? now.day - 1 : DateTime(year, month + 1, 0).day;
    const cycle = ['On Trip', 'On Trip', 'On Trip', 'On Halt', 'On Trip', 'On Trip', 'Leave', 'On Trip', 'On Workshop'];
    return AttendanceMonth(
      year: year,
      month: month,
      days: {for (var d = 1; d <= lastDay; d++) d: cycle[d % cycle.length]},
      holidays: month == 12 ? const {25: 'Christmas'} : const {},
    );
  }
}
