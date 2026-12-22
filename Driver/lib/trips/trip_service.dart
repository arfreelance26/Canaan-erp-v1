import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../config.dart';
import '../l10n.dart';

/// A trip as /driver-app/current-trip and /driver-app/trips/{id} return it.
/// No customer and no money (user's choice).
class DriverTrip {
  const DriverTrip({
    required this.tripId,
    required this.status,
    this.category,
    this.origin,
    this.destination,
    this.truck,
    this.cargo,
    this.containerSize,
    this.containers = const [],
    this.scheduledDate,
    this.approxKm,
    this.startFrom,
    this.kmLow,
    this.kmHigh,
    this.kmShort,
    this.lastKm,
    this.lastTrip,
    this.expensesTotal = 0,
    this.officeAdvance,
    this.startAdvance,
    this.startKm,
    this.expectedKm,
  });

  final String tripId; // TRP-2896
  final String status; // Assigned, Started, Loaded, On-Transit, Reached, Unloaded
  final String? category;
  final String? origin;
  final String? destination;
  final String? truck; // registration number
  final String? cargo; // IMPORT / EXPORT / EMPTY ...
  final String? containerSize; // 20 FT CONTAINER
  final List<String> containers;
  final DateTime? scheduledDate;
  final double? approxKm;

  /// Assigned trips: the first day Mark as Started works (the day before the
  /// scheduled date). Null = any time.
  final DateTime? startFrom;

  /// A typed odometer below [kmLow] or above [kmHigh] looks wrong: the app asks
  /// "Is this correct?" (never showing these numbers to the driver).
  final int? kmLow;
  final int? kmHigh;

  /// Under way with an Expected KM: an end reading below this ran a lot less
  /// than expected (±15%, the Trip Sheet's own limit).
  final int? kmShort;

  /// Start Trip only: the truck's last reading, shown under the km box (the
  /// End KM of [lastTrip]; [lastTrip] null = the truck's Our Fleet odometer).
  final int? lastKm;
  final String? lastTrip;

  /// The driver's Update Expenses payments on this trip, added up (₹).
  final int expensesTotal;

  /// Start Trip only: the Driver Advance the office entered (₹), shown under
  /// the Received Advance box. Null = the office didn't enter one.
  final int? officeAdvance;

  /// Complete Trip only: the advance he typed on Start Trip (₹), shown under
  /// the confirm box. Null = not typed (started before 2026-12-20, or by the office).
  final int? startAdvance;

  /// Complete Trip only: the km typed on Start Trip, shown under the km box.
  final int? startKm;

  /// Complete Trip only: the Expected KM (from the ERP's Approx KM), shown with
  /// the reading the trip should end near (user, 2026-12-20).
  final int? expectedKm;

  factory DriverTrip.fromJson(Map<String, dynamic> j) => DriverTrip(
    tripId: j['trip_id'] as String,
    status: j['status'] as String,
    category: j['category'] as String?,
    origin: j['origin'] as String?,
    destination: j['destination'] as String?,
    truck: j['truck'] as String?,
    cargo: j['cargo'] as String?,
    containerSize: j['container_size'] as String?,
    containers: [for (final c in (j['containers'] as List? ?? const [])) c as String],
    scheduledDate: j['scheduled_date'] == null ? null : DateTime.parse(j['scheduled_date'] as String),
    approxKm: (j['approx_km'] as num?)?.toDouble(),
    startFrom: j['start_from'] == null ? null : DateTime.parse(j['start_from'] as String),
    kmLow: (j['km_low'] as num?)?.toInt(),
    kmHigh: (j['km_high'] as num?)?.toInt(),
    kmShort: (j['km_short'] as num?)?.toInt(),
    lastKm: (j['last_km'] as num?)?.toInt(),
    lastTrip: j['last_trip'] as String?,
    expensesTotal: (j['expenses_total'] as num?)?.toInt() ?? 0,
    officeAdvance: (j['office_advance'] as num?)?.toInt(),
    startAdvance: (j['start_advance'] as num?)?.toInt(),
    startKm: (j['start_km'] as num?)?.toInt(),
    expectedKm: (j['expected_km'] as num?)?.toInt(),
  );
}

class CurrentTrip {
  const CurrentTrip({this.trip, this.moreOpen = 0});

  final DriverTrip? trip; // null = no open trip
  final int moreOpen; // other open trips after this one
}

/// Thrown with a message for the driver. [loggedOut] = the server ended the login.
class TripProblem implements Exception {
  const TripProblem(this.message, {this.loggedOut = false});

  final String message;
  final bool loggedOut;

  @override
  String toString() => message;
}

/// One line in the Trips tab.
class TripRow {
  const TripRow({
    required this.tripId,
    required this.status,
    this.origin,
    this.destination,
    this.truck,
    this.date,
    this.expensesTotal = 0,
  });

  final String tripId;
  final String status;
  final String? origin;
  final String? destination;
  final String? truck;
  final DateTime? date; // scheduled date, else assigned, else booking date

  /// The driver's Update Expenses payments on this trip, added up (₹).
  final int expensesTotal;

  factory TripRow.fromJson(Map<String, dynamic> j) => TripRow(
    tripId: j['trip_id'] as String,
    status: j['status'] as String,
    origin: j['origin'] as String?,
    destination: j['destination'] as String?,
    truck: j['truck'] as String?,
    date: j['date'] == null ? null : DateTime.parse(j['date'] as String),
    expensesTotal: (j['expenses_total'] as num?)?.toInt() ?? 0,
  );
}

/// One page of the Trips tab: open trips come with the first page only.
class TripsPage {
  const TripsPage({this.open = const [], this.past = const [], this.hasMore = false});

  final List<TripRow> open;
  final List<TripRow> past;
  final bool hasMore;
}

abstract class TripService {
  Future<CurrentTrip> currentTrip();

  /// [offset] = how many past trips are already shown.
  Future<TripsPage> trips({int offset = 0});
  Future<DriverTrip> trip(String tripId);

  /// Mark as Started: Assigned -> Started. Returns the trip as it is now.
  /// Starts the trip with the odometer the driver gave: a typed [km], a
  /// [photoPath], or both (at least one), and the advance he received in ₹
  /// ([receivedAdvance], required by the server; 0 = nothing).
  Future<DriverTrip> startTrip(String tripId, {int? km, String? photoPath, int? receivedAdvance});

  /// Mark as Trip Completed: the end odometer (km and/or photo) and a photo of
  /// the Trip Sheet (required), and the advance confirmed again ([receivedAdvance], ₹).
  Future<DriverTrip> completeTrip(
    String tripId, {
    int? km,
    String? photoPath,
    required String sheetPath,
    int? receivedAdvance,
  });
}

class BackendTripService implements TripService {
  BackendTripService({required this.token, http.Client? client, String? baseUrl})
    : _client = client ?? http.Client(),
      _base = (baseUrl ?? kApiBaseUrl).replaceAll(RegExp(r'/+$'), '');

  final String token;
  final http.Client _client;
  final String _base;

  Future<Map<String, dynamic>> _get(String path, String failure) async {
    final http.Response res;
    try {
      res = await _client
          .get(Uri.parse('$_base/driver-app$path'), headers: {'Authorization': 'Bearer $token'})
          .timeout(const Duration(seconds: 20));
    } on TimeoutException {
      throw TripProblem(tr('The server is taking too long. Pull down to try again.'));
    } on Exception {
      throw TripProblem(tr("Can't reach the server. Check your internet."));
    }
    if (res.statusCode == 401) throw TripProblem(tr('Please log in again.'), loggedOut: true);
    if (res.statusCode == 404) throw TripProblem(tr('This trip is no longer available.'));
    if (res.statusCode != 200) throw TripProblem('$failure (${res.statusCode}).');
    return jsonDecode(res.body) as Map<String, dynamic>;
  }

  @override
  Future<TripsPage> trips({int offset = 0}) async {
    final body = await _get('/trips?offset=$offset', tr("Couldn't load your trips"));
    List<TripRow> rows(String key) => [
      for (final r in body[key] as List? ?? const []) TripRow.fromJson(r as Map<String, dynamic>),
    ];
    return TripsPage(open: rows('open'), past: rows('past'), hasMore: body['has_more'] == true);
  }

  @override
  Future<DriverTrip> trip(String tripId) async =>
      DriverTrip.fromJson(await _get('/trips/${Uri.encodeComponent(tripId)}', "Couldn't load the trip"));

  /// A multipart POST with the readings and photos; the updated trip back.
  Future<DriverTrip> _sendTrip(
    String tripId,
    String action,
    String failure, {
    int? km,
    Map<String, String> photos = const {},
    Map<String, String> fields = const {},
  }) async {
    final http.Response res;
    try {
      final req = http.MultipartRequest(
        'POST',
        Uri.parse('$_base/driver-app/trips/${Uri.encodeComponent(tripId)}/$action'),
      )..headers['Authorization'] = 'Bearer $token';
      if (km != null) req.fields['km'] = '$km';
      req.fields.addAll(fields);
      for (final p in photos.entries) {
        req.files.add(await http.MultipartFile.fromPath(p.key, p.value));
      }
      res = await http.Response.fromStream(await _client.send(req).timeout(const Duration(seconds: 90)));
    } on TimeoutException {
      throw TripProblem(tr("The server is taking too long. Check the trip's status, then try again."));
    } on Exception {
      throw TripProblem(tr("Can't reach the server. Check your internet and try again."));
    }
    if (res.statusCode == 401) throw TripProblem(tr('Please log in again.'), loggedOut: true);
    if (res.statusCode != 200) {
      String? detail;
      try {
        final d = (jsonDecode(res.body) as Map<String, dynamic>)['detail'];
        if (d is String) detail = trServer(d);
      } catch (_) {}
      throw TripProblem(detail ?? '$failure (${res.statusCode}).');
    }
    return DriverTrip.fromJson(jsonDecode(res.body) as Map<String, dynamic>);
  }

  @override
  Future<DriverTrip> startTrip(String tripId, {int? km, String? photoPath, int? receivedAdvance}) => _sendTrip(
    tripId,
    'start',
    tr("Couldn't start the trip"),
    km: km,
    photos: {'photo': ?photoPath},
    fields: {if (receivedAdvance != null) 'received_advance': '$receivedAdvance'},
  );

  @override
  Future<DriverTrip> completeTrip(
    String tripId, {
    int? km,
    String? photoPath,
    required String sheetPath,
    int? receivedAdvance,
  }) => _sendTrip(
    tripId,
    'complete',
    tr("Couldn't complete the trip"),
    km: km,
    photos: {'photo': ?photoPath, 'sheet': sheetPath},
    fields: {if (receivedAdvance != null) 'received_advance': '$receivedAdvance'},
  );

  @override
  Future<CurrentTrip> currentTrip() async {
    final body = await _get('/current-trip', tr("Couldn't load your trip"));
    final trip = body['trip'];
    return CurrentTrip(
      trip: trip == null ? null : DriverTrip.fromJson(trip as Map<String, dynamic>),
      moreOpen: (body['more_open'] as num?)?.toInt() ?? 0,
    );
  }
}

/// USE_BACKEND=false: a sample trip, so the card can be seen without the ERP.
class DemoTripService implements TripService {
  const DemoTripService();

  static String _demoStatus = 'Assigned';

  @override
  Future<DriverTrip> startTrip(String tripId, {int? km, String? photoPath, int? receivedAdvance}) async {
    _demoStatus = 'Started';
    return (await currentTrip()).trip!;
  }

  @override
  Future<DriverTrip> completeTrip(
    String tripId, {
    int? km,
    String? photoPath,
    required String sheetPath,
    int? receivedAdvance,
  }) async {
    _demoStatus = 'Completed';
    return (await currentTrip()).trip!;
  }

  @override
  Future<CurrentTrip> currentTrip() async => CurrentTrip(
    trip: DriverTrip(
      tripId: 'TRP-0000',
      status: _demoStatus,
      category: 'EXPORT TRIP (OUTSTATION)',
      origin: 'TUTICORIN',
      destination: 'SALEM',
      truck: 'TN 69 AB 1234',
      cargo: 'EXPORT',
      containerSize: '20 FT CONTAINER',
      containers: const ['ABCU1234567'],
      scheduledDate: DateTime.now(),
      approxKm: 320,
    ),
  );

  @override
  Future<TripsPage> trips({int offset = 0}) async {
    final now = DateTime.now();
    if (offset > 0) return const TripsPage();
    return TripsPage(
      open: [
        TripRow(
          tripId: 'TRP-0000',
          status: 'Started',
          origin: 'TUTICORIN',
          destination: 'SALEM',
          truck: 'TN 69 AB 1234',
          date: now,
        ),
      ],
      past: [
        for (var i = 1; i <= 8; i++)
          TripRow(
            tripId: 'TRP-000$i',
            status: i == 3 ? 'Cancelled' : 'Completed',
            origin: i.isEven ? 'SALEM' : 'TUTICORIN',
            destination: i.isEven ? 'TUTICORIN' : 'COIMBATORE',
            truck: 'TN 69 AB 1234',
            date: now.subtract(Duration(days: i * 4)),
          ),
      ],
    );
  }

  @override
  Future<DriverTrip> trip(String tripId) async {
    final row = [...(await trips()).open, ...(await trips()).past].firstWhere((r) => r.tripId == tripId);
    return DriverTrip(
      tripId: row.tripId,
      status: row.status,
      category: 'LOCAL',
      cargo: 'EXPORT',
      origin: row.origin,
      destination: row.destination,
      truck: row.truck,
      containerSize: '20 FT CONTAINER',
      containers: const ['ABCU1234567'],
      scheduledDate: row.date,
      approxKm: 17,
    );
  }
}
