import 'dart:convert';

import 'package:captain/trips/trip_details_page.dart';
import 'package:captain/trips/trip_service.dart';
import 'package:captain/trips/expenses_service.dart';
import 'package:captain/trips/trips_tab.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

TripRow _row(String id, String status, DateTime d, {int spent = 0}) => TripRow(
  tripId: id,
  status: status,
  origin: 'tuticorin',
  destination: 'Salem',
  truck: 'TN69AP3350',
  date: d,
  expensesTotal: spent,
);

class _Fake implements TripService {
  final offsets = <int>[];
  int spent8 = 1540; // TRP-8's expenses on the server

  @override
  Future<CurrentTrip> currentTrip() async => const CurrentTrip();

  @override
  Future<TripsPage> trips({int offset = 0}) async {
    offsets.add(offset);
    if (offset == 0) {
      return TripsPage(
        open: [_row('TRP-9', 'Assigned', DateTime(2026, 12, 20))],
        past: [
          _row('TRP-8', 'Completed', DateTime(2026, 12, 2), spent: spent8),
          _row('TRP-7', 'Cancelled', DateTime(2026, 11, 20)),
          _row('TRP-6', 'Completed', DateTime(2026, 11, 3)),
        ],
        hasMore: true,
      );
    }
    return TripsPage(past: [_row('TRP-5', 'Completed', DateTime(2026, 10, 1))]);
  }

  @override
  Future<DriverTrip> trip(String tripId) async => DriverTrip(
    tripId: tripId,
    status: 'Completed',
    category: 'LOCAL',
    cargo: 'EXPORT',
    origin: 'tuticorin',
    destination: 'Salem',
    truck: 'TN69AP3350',
    containerSize: '20 FT CONTAINER',
    containers: const ['ECMU1879988'],
    scheduledDate: DateTime(2026, 12, 2),
    approxKm: 17,
  );

  @override
  Future<DriverTrip> startTrip(String tripId, {int? km, String? photoPath, int? receivedAdvance}) =>
      throw UnimplementedError();

  @override
  Future<DriverTrip> completeTrip(
    String tripId, {
    int? km,
    String? photoPath,
    required String sheetPath,
    int? receivedAdvance,
  }) => throw UnimplementedError();
}

void main() {
  test('month labels', () {
    expect(monthLabel(DateTime(2026, 11, 3)), 'November 2026');
    expect(monthLabel(null), 'No date');
  });

  test('backend reads a page and one trip, with no customer', () async {
    final s = BackendTripService(
      token: 't',
      baseUrl: 'http://erp.test',
      client: MockClient((req) async {
        if (req.url.path == '/driver-app/trips') {
          expect(req.url.queryParameters['offset'], '20');
          return http.Response(
            jsonEncode({
              'open': [],
              'past': [
                {
                  'trip_id': 'TRP-1',
                  'status': 'Completed',
                  'origin': 'A',
                  'destination': 'B',
                  'truck': 'T',
                  'date': '2026-11-03',
                },
              ],
              'has_more': false,
            }),
            200,
          );
        }
        if (req.url.path == '/driver-app/trips/TRP-404') return http.Response('{"detail":"Trip not found"}', 404);
        return http.Response(
          jsonEncode({
            'trip_id': 'TRP-1',
            'status': 'Completed',
            'category': 'LOCAL',
            'origin': 'A',
            'destination': 'B',
            'truck': 'T',
            'cargo': 'EXPORT',
            'container_size': null,
            'containers': [],
            'scheduled_date': '2026-11-03',
            'approx_km': 17,
          }),
          200,
        );
      }),
    );
    final page = await s.trips(offset: 20);
    expect(page.past.single.date, DateTime(2026, 11, 3));
    expect((await s.trip('TRP-1')).cargo, 'EXPORT');
    await expectLater(s.trip('TRP-404'), throwsA(isA<TripProblem>()));
  });

  testWidgets('open trips first, past ones by month; loads more; opens details', (tester) async {
    tester.view.physicalSize = const Size(1080, 2600);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    final fake = _Fake();
    final spent = DemoExpensesService(canAdd: false);
    await spent.add('TRP-8', 'parking', 260);
    await spent.add('TRP-8', 'port_pass', 300);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TripsTab(service: fake, expenses: spent),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('NOW & UPCOMING'), findsOneWidget);
    expect(find.text('DECEMBER 2026 · 1 TRIP'), findsOneWidget);
    expect(find.text('NOVEMBER 2026 · 2 TRIPS'), findsOneWidget);
    expect(find.text('TUTICORIN → SALEM'), findsWidgets);
    // Everything fits on screen, so the next page loads right away.
    expect(fake.offsets, [0, 3]);
    expect(find.text('OCTOBER 2026 · 1 TRIP'), findsOneWidget);

    // A trip with expenses shows its total on the row; others show nothing.
    expect(find.text('₹ 1,540'), findsOneWidget);
    expect(find.byKey(const Key('trip-spent-TRP-7')), findsNothing);

    await tester.tap(find.byKey(const Key('trip-TRP-8')));
    await tester.pumpAndSettle();
    expect(find.byType(TripDetailsPage), findsOneWidget);
    expect(find.text('ECMU1879988'), findsOneWidget);
    expect(find.text('Export'), findsOneWidget);
    expect(find.text('≈ 17 km'), findsOneWidget);

    // The Expenses card: total, each expense, tap for its payments; no button on a finished trip.
    await tester.scrollUntilVisible(find.byKey(const Key('trip-expenses')), 200);
    expect(tester.widget<Text>(find.byKey(const Key('trip-expenses-total'))).data, '560');
    expect(find.text('Parking'), findsOneWidget);
    expect(find.text('₹ 260'), findsOneWidget);
    expect(find.textContaining('Paid '), findsNWidgets(2)); // one payment each: when it was paid
    expect(find.byKey(const Key('details-update-expenses')), findsNothing);
  });

  testWidgets('opening the tab again fetches fresh totals (expenses added on the Dashboard)', (tester) async {
    final fake = _Fake();
    final shown = ValueNotifier<int>(0);
    addTearDown(shown.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TripsTab(service: fake, expenses: DemoExpensesService(), shown: shown),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('₹ 1,540'), findsOneWidget);
    fake.spent8 = 2090; // the driver added ₹550 from the Dashboard card
    shown.value++; // and came back to the Trips tab
    await tester.pumpAndSettle();
    expect(find.text('₹ 2,090'), findsOneWidget);
    expect(find.text('₹ 1,540'), findsNothing);
  });
}
