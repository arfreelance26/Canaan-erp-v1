import 'dart:convert';

import 'package:captain/attendance/month_page.dart';
import 'package:captain/attendance/month_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class _Fake implements MonthAttendanceService {
  final asked = <String>[];

  @override
  Future<AttendanceMonth> month(int year, int month) async {
    asked.add('$year-$month');
    if (year == 2026 && month == 12) {
      return const AttendanceMonth(
        year: 2026,
        month: 12,
        days: {1: 'On Trip', 2: 'On Trip', 3: 'On Halt', 4: 'Leave', 5: 'On Leave'},
        holidays: {25: 'Christmas'},
      );
    }
    return AttendanceMonth(year: year, month: month);
  }
}

Future<_Fake> _pump(WidgetTester tester) async {
  tester.view.physicalSize = const Size(1080, 2600);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  final fake = _Fake();
  await tester.pumpWidget(
    MaterialApp(
      home: AttendanceMonthPage(service: fake, today: DateTime(2026, 12, 14)),
    ),
  );
  await tester.pumpAndSettle();
  return fake;
}

void main() {
  test('backend asks for yyyy-mm and reads the days', () async {
    final s = BackendMonthAttendanceService(
      token: 't',
      baseUrl: 'http://erp.test',
      client: MockClient((req) async {
        expect(req.url.queryParameters['month'], '2026-03');
        return http.Response(
          jsonEncode({
            'month': '2026-03',
            'days': [
              {'date': '2026-03-02', 'status': 'On Trip'},
            ],
            'holidays': [
              {'date': '2026-03-10', 'name': 'Holiday'},
            ],
            'counts': {'On Trip': 1},
          }),
          200,
        );
      }),
    );
    final m = await s.month(2026, 3);
    expect(m.days, {2: 'On Trip'});
    expect(m.holidays, {10: 'Holiday'});
  });

  testWidgets('summary merges Leave and On Leave; tap a day; holiday shown', (tester) async {
    await _pump(tester);
    expect(find.text('December 2026'), findsOneWidget);
    expect(find.text('On Trip 2'), findsOneWidget);
    expect(find.text('On Halt 1'), findsOneWidget);
    expect(find.text('Leave 2'), findsOneWidget);

    await tester.tap(find.byKey(const Key('day-3')));
    await tester.pump();
    expect(find.text('Thursday, 3 December'), findsOneWidget);
    expect(find.descendant(of: find.byKey(const Key('day-line')), matching: find.text('On Halt')), findsOneWidget);

    await tester.tap(find.byKey(const Key('day-25')));
    await tester.pump();
    expect(find.text('Not yet'), findsOneWidget);
    expect(find.text('Holiday: Christmas'), findsOneWidget);
  });

  testWidgets('can go back to earlier months but not past this month', (tester) async {
    final fake = await _pump(tester);
    await tester.tap(find.byKey(const Key('month-next')));
    await tester.pumpAndSettle();
    expect(find.text('December 2026'), findsOneWidget); // next is switched off

    await tester.tap(find.byKey(const Key('month-back')));
    await tester.pumpAndSettle();
    expect(find.text('November 2026'), findsOneWidget);
    expect(find.text('Nothing marked this month yet.'), findsOneWidget);
    for (var i = 0; i < 11; i++) {
      await tester.tap(find.byKey(const Key('month-back')));
      await tester.pumpAndSettle();
    }
    expect(find.text('December 2025'), findsOneWidget);
    expect(fake.asked.first, '2026-12');
    expect(fake.asked.last, '2025-12');
  });
}
