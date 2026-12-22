import 'package:captain/attendance/month_page.dart';
import 'package:captain/attendance/month_service.dart';
import 'package:captain/dashboard_tiles.dart';
import 'package:captain/documents/documents_service.dart';
import 'package:captain/documents/my_documents_page.dart';
import 'package:captain/documents/truck_documents_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('three buttons, in order, each opening its page', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: DashboardTiles(documents: const DemoDocumentsService(), attendance: const DemoMonthAttendanceService()),
        ),
      ),
    );
    final labels = ['My Documents', 'Truck Documents', 'Attendance'];
    final pos = [for (final l in labels) tester.getCenter(find.text(l.toUpperCase()))];
    expect(pos[0].dy, pos[1].dy);
    expect(pos[0].dx < pos[1].dx, isTrue);
    expect(pos[2].dy > pos[0].dy, isTrue);
    expect(find.text('APPLY LEAVE'), findsNothing); // removed (user, 2026-12-20)

    Future<void> open(String label) async {
      await tester.tap(find.byKey(Key('tile-$label')));
      await tester.pumpAndSettle();
    }

    Future<void> back() async {
      await tester.pageBack();
      await tester.pumpAndSettle();
    }

    await open('My Documents');
    expect(find.byType(MyDocumentsPage), findsOneWidget);
    await back();
    await open('Truck Documents');
    expect(find.byType(TruckDocumentsPage), findsOneWidget);
    await back();
    await open('Attendance');
    expect(find.byType(AttendanceMonthPage), findsOneWidget);
  });
}
