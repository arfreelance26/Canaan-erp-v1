import 'dart:convert';
import 'dart:io';

import 'package:captain/attendance/attendance_card.dart';
import 'package:captain/attendance/attendance_models.dart';
import 'package:captain/attendance/attendance_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  test('statuses use the ERP text', () {
    expect(AttendanceStatus.onTrip.serverValue, 'On Trip');
    expect(AttendanceStatus.fromServer('On Workshop'), AttendanceStatus.onWorkshop);
    expect(AttendanceStatus.fromServer('unknown'), AttendanceStatus.notMarked);
  });

  test('a record goes to and from the server shape', () {
    final r = DriverAttendance.fromJson({
      'id': 7,
      'driver_id': 'CGI-D001',
      'date': '2026-12-14',
      'status': 'Present',
      'check_in_time': '08:05',
      'marked_at': '2026-12-14T08:05:00',
      'workshop_advance': 500,
    });
    expect(r.status, AttendanceStatus.present);
    expect(r.workshopAdvance, 500.0);
    final json = r.toJson();
    expect(json['date'], '2026-12-14');
    expect(json['status'], 'Present');
  });

  test('the local service marks today only', () async {
    var now = DateTime(2026, 12, 14, 8, 5);
    final s = LocalAttendanceService(clock: () => now);
    expect((await s.today('CGI-D001')).status, AttendanceStatus.notMarked);
    final saved = await s.mark('CGI-D001', AttendanceStatus.present);
    expect(saved.checkInTime, '08:05');
    expect((await s.today('CGI-D001')).status, AttendanceStatus.present);
    now = DateTime(2026, 12, 15, 7);
    expect((await s.today('CGI-D001')).status, AttendanceStatus.notMarked);
  });

  test('time shows as AM / PM', () {
    expect(formatTime('08:05'), '8:05 AM');
    expect(formatTime('00:30'), '12:30 AM');
    expect(formatTime('17:45'), '5:45 PM');
  });

  testWidgets('I\'M PRESENT asks On Trip / Halt / Workshop, then takes a selfie and shows it on the card', (
    tester,
  ) async {
    var cameraOpened = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AttendanceCard(
              driverId: 'CGI-D001',
              getLocation: () async => const MarkLocation(8.76420, 78.13480, accuracyMeters: 12),
              takePhoto: () async {
                cameraOpened++;
                return 'selfie.jpg';
              },
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Not marked yet'), findsOneWidget);
    expect(find.byType(Image), findsNothing);
    await tester.tap(find.byKey(const Key('mark-present')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('present-On Trip')));
    await tester.pumpAndSettle();
    expect(cameraOpened, 1);
    expect(find.textContaining('On Trip · '), findsOneWidget);
    expect(find.text("You're marked for today"), findsOneWidget);
    expect(find.byType(Image), findsWidgets);
    expect(find.byType(MarkMap), findsOneWidget);
    expect(find.textContaining('8.76420, 78.13480'), findsOneWidget);
  });

  testWidgets('backing out of the camera leaves the day unmarked', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AttendanceCard(
              driverId: 'CGI-D001',
              getLocation: () async => const MarkLocation(8.7642, 78.1348),
              takePhoto: () async => null,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('mark-present')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('present-On Trip')));
    await tester.pumpAndSettle();
    expect(find.text('Not marked yet'), findsOneWidget);
    expect(find.text("I'M PRESENT"), findsOneWidget);
  });

  testWidgets('no location means no mark, and the camera never opens', (tester) async {
    var cameraOpened = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AttendanceCard(
              driverId: 'CGI-D001',
              getLocation: () async => throw const LocationProblem('Allow location access to mark attendance.'),
              takePhoto: () async {
                cameraOpened++;
                return 'selfie.jpg';
              },
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('mark-present')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('present-On Trip')));
    await tester.pumpAndSettle();
    expect(cameraOpened, 0);
    expect(find.text('Allow location access to mark attendance.'), findsOneWidget);
    expect(find.text('Not marked yet'), findsOneWidget);
  });

  testWidgets('the I\'M PRESENT box offers three kinds; cancel marks nothing', (tester) async {
    var cameraOpened = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AttendanceCard(
              driverId: 'CGI-D001',
              getLocation: () async => const MarkLocation(8.7642, 78.1348),
              takePhoto: () async {
                cameraOpened++;
                return 'selfie.jpg';
              },
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('ON LEAVE'), findsOneWidget);
    await tester.tap(find.byKey(const Key('mark-present')));
    await tester.pumpAndSettle();
    expect(find.text('Where are you today?'), findsOneWidget);
    for (final k in ['ON TRIP', 'ON HALT', 'ON WORKSHOP']) {
      expect(find.text(k), findsOneWidget);
    }
    await tester.tap(find.byKey(const Key('present-cancel')));
    await tester.pumpAndSettle();
    expect(cameraOpened, 0);
    expect(find.text('Not marked yet'), findsOneWidget);

    await tester.tap(find.byKey(const Key('mark-present')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('present-On Workshop')));
    await tester.pumpAndSettle();
    expect(cameraOpened, 1);
    expect(find.textContaining('On Workshop · '), findsOneWidget);
    expect(find.byType(MarkMap), findsOneWidget);
  });

  testWidgets('On Leave asks once, needs no selfie, and marks the day', (tester) async {
    var cameraOpened = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AttendanceCard(
              driverId: 'CGI-D001',
              getLocation: () async => const MarkLocation(8.7642, 78.1348),
              takePhoto: () async {
                cameraOpened++;
                return 'selfie.jpg';
              },
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('mark-leave')));
    await tester.pumpAndSettle();
    expect(find.text('On leave today?'), findsOneWidget);
    await tester.tap(find.byKey(const Key('leave-cancel')));
    await tester.pumpAndSettle();
    expect(find.text('Not marked yet'), findsOneWidget);

    await tester.tap(find.byKey(const Key('mark-leave')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('leave-yes')));
    await tester.pumpAndSettle();
    expect(cameraOpened, 0);
    expect(find.textContaining('Leave · '), findsOneWidget);
    expect(find.text("You're on leave today"), findsOneWidget);
  });

  test('the date pill reads like "Mon, 14 Dec"', () {
    expect(longDay(DateTime(2026, 12, 14)), 'Mon, 14 Dec');
  });

  test('marks go to the ERP with the selfie and location; a second mark is refused', () async {
    final dir = Directory.systemTemp.createTempSync('selfie');
    addTearDown(() => dir.deleteSync(recursive: true));
    final selfie = File('${dir.path}/b.jpg')..writeAsBytesSync([0xFF, 0xD8, 0xFF, 0xD9]);
    final posted = <String>[];
    final bodies = <String>[];
    var server = 'Not Marked';
    final s = BackendAttendanceService(
      token: 't',
      baseUrl: 'http://x',
      client: MockClient((req) async {
        expect(req.url.path, '/driver-app/attendance/today');
        if (req.method == 'POST') {
          final body = latin1.decode(req.bodyBytes);
          bodies.add(body);
          final st = RegExp(r'name="status"\r\n\r\n([^\r]+)').firstMatch(body)!.group(1)!;
          posted.add(st);
          if (server != 'Not Marked') {
            return http.Response(jsonEncode({'detail': 'Today is already marked $server.'}), 409);
          }
          server = st;
          return http.Response(
            jsonEncode({'date': '2026-12-21', 'status': st, 'check_in_time': '09:05', 'marked_at': null}),
            201,
          );
        }
        return http.Response(
          jsonEncode({
            'date': '2026-12-21',
            'status': server,
            'check_in_time': null,
            'marked_at': null,
            'trip_under_way': true,
          }),
          200,
        );
      }),
    );
    final before = await s.today('D1');
    expect((before.status, before.tripUnderWay), (AttendanceStatus.notMarked, true));

    final trip = await s.mark(
      'D1',
      AttendanceStatus.onTrip,
      photoPath: selfie.path,
      location: const MarkLocation(13.08, 80.27, accuracyMeters: 9),
    );
    expect(posted, ['On Trip']);
    expect(bodies.single, contains('name="photo"; filename="b.jpg"'));
    expect(bodies.single, contains('name="latitude"\r\n\r\n13.08'));
    expect(bodies.single, contains('name="longitude"\r\n\r\n80.27'));
    expect((trip.status, trip.checkInTime, trip.photoPath), (AttendanceStatus.onTrip, '09:05', selfie.path));
    final again = await s.today('D1');
    expect((again.status, again.photoPath), (AttendanceStatus.onTrip, selfie.path));

    await expectLater(
      s.mark('D1', AttendanceStatus.leave),
      throwsA(isA<AttendanceProblem>().having((e) => e.message, 'message', 'Today is already marked On Trip.')),
    );
  });

  test('the office changed the day: the card is told, and the selfie stays', () async {
    final dir = Directory.systemTemp.createTempSync('selfie');
    addTearDown(() => dir.deleteSync(recursive: true));
    final selfie = File('${dir.path}/me.jpg')..writeAsBytesSync([0xFF, 0xD8, 0xFF, 0xD9]);
    var status = 'Not Marked';
    var changed = false;
    final s = BackendAttendanceService(
      token: 't',
      baseUrl: 'http://x',
      client: MockClient((req) async {
        if (req.method == 'POST') {
          status = 'On Trip';
          return http.Response(
            jsonEncode({'date': '2026-12-21', 'status': status, 'check_in_time': '09:05', 'marked_at': null}),
            201,
          );
        }
        return http.Response(
          jsonEncode({
            'date': '2026-12-21',
            'status': status,
            'check_in_time': '09:05',
            'marked_at': null,
            'changed_by_office': changed,
            'has_photo': true,
          }),
          200,
        );
      }),
    );
    await s.mark('D1', AttendanceStatus.onTrip, photoPath: selfie.path, location: const MarkLocation(13, 80));
    status = 'Leave';
    changed = true;
    final now = await s.today('D1');
    expect((now.status, now.changedByOffice, now.photoPath), (AttendanceStatus.leave, true, selfie.path));
    expect((now.latitude, now.longitude), (13, 80));
  });

  test('after the app was closed, the selfie comes back from the server', () async {
    final day = DateTime.now();
    final safe = 'D-${day.microsecondsSinceEpoch}';
    final cached = File('${Directory.systemTemp.path}/selfie_${safe}_${day.year}-${day.month}-${day.day}.jpg');
    addTearDown(() {
      if (cached.existsSync()) cached.deleteSync();
    });
    var photoCalls = 0;
    final iso = '${day.year}-${day.month.toString().padLeft(2, '0')}-${day.day.toString().padLeft(2, '0')}';
    final s = BackendAttendanceService(
      token: 't',
      baseUrl: 'http://x',
      client: MockClient((req) async {
        if (req.url.path == '/driver-app/attendance/today/photo') {
          photoCalls++;
          expect(req.headers['Authorization'], 'Bearer t');
          return http.Response.bytes([0xFF, 0xD8, 0xFF, 0xD9], 200);
        }
        return http.Response(
          jsonEncode({
            'date': iso,
            'status': 'On Workshop',
            'check_in_time': '08:10',
            'marked_at': null,
            'has_photo': true,
            'latitude': 9.5,
            'longitude': 78.1,
          }),
          200,
        );
      }),
    );
    final first = await s.today(safe);
    expect(first.photoPath, cached.path);
    expect(cached.readAsBytesSync(), [0xFF, 0xD8, 0xFF, 0xD9]);
    expect((first.latitude, first.longitude, first.changedByOffice), (9.5, 78.1, false));
    await s.today(safe); // saved once, not fetched again
    expect(photoCalls, 1);
  });

  testWidgets('the card says when the office changed the day', (tester) async {
    final svc = _Changed();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AttendanceCard(driverId: 'D1', service: svc),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('changed-by-office')), findsNothing);
    svc.changed = true;
    await tester.state<AttendanceCardState>(find.byType(AttendanceCard)).reload();
    await tester.pumpAndSettle();
    expect(find.text('Changed by the office'), findsOneWidget);
    expect(find.textContaining('Leave · '), findsOneWidget);
  });

  testWidgets('On Halt is greyed out when no trip is under way', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AttendanceCard(driverId: 'D1', service: _NoTrip(), takePhoto: () async => 'x.jpg'),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('mark-present')));
    await tester.pumpAndSettle();
    expect(find.text('Only during a trip'), findsOneWidget);
    await tester.tap(find.byKey(const Key('present-On Halt')));
    await tester.pumpAndSettle();
    expect(find.text('Where are you today?'), findsOneWidget); // still open: nothing picked
  });
}

class _Changed extends LocalAttendanceService {
  bool changed = false;
  @override
  Future<DriverAttendance> today(String driverId) async {
    final day = await super.today(driverId);
    if (!changed) return day.copyWith(status: AttendanceStatus.onTrip, checkInTime: '08:55');
    return day.copyWith(status: AttendanceStatus.leave, checkInTime: '08:55', changedByOffice: true);
  }
}

class _NoTrip extends LocalAttendanceService {
  @override
  Future<DriverAttendance> today(String driverId) async => (await super.today(driverId)).copyWith(tripUnderWay: false);
}
