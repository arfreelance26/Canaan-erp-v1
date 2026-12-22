import 'dart:convert';

import 'package:captain/trips/expenses_service.dart';
import 'package:captain/trips/odometer_store.dart';
import 'package:captain/trips/trip_card.dart';
import 'package:captain/trips/trip_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class _FakeTrips implements TripService {
  _FakeTrips(this.result);

  Object result; // CurrentTrip or TripProblem
  int calls = 0;

  @override
  Future<CurrentTrip> currentTrip() async {
    calls++;
    final r = result;
    if (r is TripProblem) throw r;
    return r as CurrentTrip;
  }

  @override
  Future<TripsPage> trips({int offset = 0}) async => const TripsPage();

  @override
  Future<DriverTrip> trip(String tripId) => throw UnimplementedError();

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

Future<void> _pump(WidgetTester tester, TripService service, {VoidCallback? onLoggedOut}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: TripCard(
            service: service,
            odometer: MemoryOdometerStore(),
            expenses: DemoExpensesService(),
            onLoggedOut: onLoggedOut,
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  test('names and sizes are tidied for the card', () {
    expect(tidyText('TUTICORIN'), 'Tuticorin');
    expect(tidyText('V.O.C Port'), 'V.O.C Port');
    expect(shortSize('20 FT CONTAINER'), '20 ft');
    expect(shortSize('2 X 20 FEET CONTAINERS'), '2 × 20 ft');
    expect(shortDate(DateTime(2026, 12, 5)), '5 Dec');
    expect(longDate(DateTime(2026, 12, 5)), '5 Dec 2026');
  });

  test('the backend reply is read, and a 401 means logged out', () async {
    final ok = BackendTripService(
      token: 't',
      baseUrl: 'http://erp.test',
      client: MockClient((req) async {
        expect(req.url.path, '/driver-app/current-trip');
        expect(req.headers['Authorization'], 'Bearer t');
        return http.Response(
          jsonEncode({
            'trip': {
              'trip_id': 'TRP-2896',
              'status': 'Started',
              'origin': 'TUTICORIN',
              'destination': 'SALEM',
              'containers': ['ECMU1879988'],
              'scheduled_date': '2026-12-02',
              'approx_km': 320,
            },
            'more_open': 2,
          }),
          200,
        );
      }),
    );
    final current = await ok.currentTrip();
    expect(current.trip?.tripId, 'TRP-2896');
    expect(current.trip?.scheduledDate, DateTime(2026, 12, 2));
    expect(current.moreOpen, 2);

    final ended = BackendTripService(
      token: 't',
      baseUrl: 'http://erp.test',
      client: MockClient((_) async => http.Response('{"detail":"Please log in again."}', 401)),
    );
    await expectLater(ended.currentTrip(), throwsA(isA<TripProblem>().having((e) => e.loggedOut, 'loggedOut', true)));
  });

  testWidgets('shows the trip: route, truck, container, date', (tester) async {
    await _pump(
      tester,
      _FakeTrips(
        CurrentTrip(
          moreOpen: 1,
          trip: DriverTrip(
            tripId: 'TRP-2896',
            status: 'Started',
            origin: 'TUTICORIN',
            destination: 'SALEM',
            truck: 'TN 69 AB 1234',
            containerSize: '20 FT CONTAINER',
            containers: const ['ECMU1879988'],
            scheduledDate: DateTime(2026, 12, 2),
            approxKm: 320,
            expensesTotal: 1550,
          ),
        ),
      ),
    );
    expect(find.text('CURRENT TRIP'), findsOneWidget);
    expect(find.text('Expenses so far'), findsOneWidget);
    expect(find.text('₹ 1,550'), findsOneWidget);
    expect(find.text('TRP-2896'), findsOneWidget);
    expect(find.text('Started'), findsOneWidget);
    expect(find.text('TUTICORIN'), findsOneWidget);
    expect(find.text('SALEM'), findsOneWidget);
    expect(find.text('≈ 320 km'), findsOneWidget);
    expect(find.text('TN 69 AB 1234'), findsOneWidget);
    expect(find.text('Truck No'), findsOneWidget);
    expect(find.text('Scheduled Trip Date'), findsOneWidget);
    expect(find.text('2 Dec 2026'), findsOneWidget);
    expect(find.textContaining('ECMU1879988'), findsNothing);
    expect(find.text('Container'), findsNothing);
    expect(find.text('Customer'), findsNothing);
    expect(find.text('1 more trip assigned after this'), findsOneWidget);
  });

  testWidgets('a started trip with no payments yet says None yet', (tester) async {
    await _pump(
      tester,
      _FakeTrips(
        const CurrentTrip(
          trip: DriverTrip(tripId: 'TRP-1', status: 'Started'),
        ),
      ),
    );
    expect(find.text('None yet'), findsOneWidget);
  });

  testWidgets('an assigned trip shows no expenses line', (tester) async {
    await _pump(
      tester,
      _FakeTrips(
        const CurrentTrip(
          trip: DriverTrip(tripId: 'TRP-2', status: 'Assigned'),
        ),
      ),
    );
    expect(find.text('Expenses so far'), findsNothing);
  });

  testWidgets('no open trip says so', (tester) async {
    await _pump(tester, _FakeTrips(const CurrentTrip()));
    expect(find.text('No trip assigned right now.'), findsOneWidget);
  });

  testWidgets('a network problem shows Try again, which loads again', (tester) async {
    final fake = _FakeTrips(const TripProblem("Can't reach the server. Check your internet."));
    await _pump(tester, fake);
    expect(find.text("Can't reach the server. Check your internet."), findsOneWidget);
    fake.result = const CurrentTrip();
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    expect(fake.calls, 2);
    expect(find.text('No trip assigned right now.'), findsOneWidget);
  });

  testWidgets('an ended login logs the driver out', (tester) async {
    var loggedOut = false;
    await _pump(
      tester,
      _FakeTrips(const TripProblem('Please log in again.', loggedOut: true)),
      onLoggedOut: () => loggedOut = true,
    );
    expect(loggedOut, isTrue);
  });
}
