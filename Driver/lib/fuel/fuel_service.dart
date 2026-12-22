import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../config.dart';
import '../l10n.dart';
import '../trips/trip_service.dart' show TripProblem;

/// What the fill is: diesel (the Fuel tab) or AdBlue (the AdBlue tab, the same
/// flow - user, 2026-12-20).
enum Fluid {
  diesel('/fuel'),
  adblue('/adblue');

  const Fluid(this.path);

  /// The driver-app route the fills go to.
  final String path;
}

/// A company truck to fill diesel for (any truck, user 2026-12-19).
class FuelTruck {
  const FuelTruck({
    required this.id,
    required this.number,
    this.lastKm,
    this.lastFillKm,
    this.lastFillDate,
    this.avgKmpl,
    this.rate,
    this.rateFrom,
  });

  final int id;
  final String number;

  /// The truck's highest known odometer (Fuel History, drivers' fills, Our Fleet).
  final int? lastKm;

  /// The truck's last diesel fill (Fuel History, or a driver's fill still waiting): its km and day.
  final int? lastFillKm;
  final DateTime? lastFillDate;

  /// What a typed km is checked against: the last diesel fill shown under the
  /// km box (user, 2026-12-20), or the last known reading for a truck never filled.
  int? get refKm => lastFillKm ?? lastKm;

  /// The truck's usual km per litre (the ERP's Fuel History average).
  final double? avgKmpl;

  /// AdBlue: the rate filled in for the driver, still editable (user, 2026-12-20).
  final double? rate;

  /// Where [rate] came from: "maker:" and the name (the manufacturer's AdBlue rate) or "last".
  final String? rateFrom;

  factory FuelTruck.fromJson(Map<String, dynamic> j) => FuelTruck(
    id: (j['id'] as num).toInt(),
    number: j['number'] as String? ?? '',
    lastKm: (j['last_km'] as num?)?.toInt(),
    lastFillKm: (j['last_fill_km'] as num?)?.toInt(),
    lastFillDate: j['last_fill_date'] == null ? null : DateTime.parse(j['last_fill_date'] as String),
    avgKmpl: (j['avg_kmpl'] as num?)?.toDouble(),
    rate: (j['rate'] as num?)?.toDouble(),
    rateFrom: j['rate_from'] as String?,
  );
}

class FuelTrucks {
  const FuelTrucks({required this.trucks, this.ownTruckId});

  final List<FuelTruck> trucks;

  /// Picked at first: the trip's truck, else the driver's assigned truck.
  final int? ownTruckId;
}

/// A diesel fill the driver sent.
class FuelFill {
  const FuelFill({
    required this.id,
    required this.truckNumber,
    required this.odometer,
    required this.litres,
    required this.sentAt,
    required this.status,
    this.amount,
    this.rate,
    this.trip,
    this.mileage,
    this.edited = false,
  });

  final int id;
  final String truckNumber;
  final int odometer;
  final double litres;

  /// Rupees on the bill (null on fills sent before the app asked for it).
  final double? amount;

  /// The diesel rate per litre the driver typed.
  final double? rate;
  final DateTime sentAt;

  /// "Sent" (waiting for the office), "Added" (in Fuel History) or "Not used".
  final String status;
  final String? trip;

  /// km per litre, once the office added it to Fuel History.
  final double? mileage;

  /// The office corrected the km, litres, rate or amount after checking the photos.
  final bool edited;

  factory FuelFill.fromJson(Map<String, dynamic> j) => FuelFill(
    id: (j['id'] as num).toInt(),
    truckNumber: j['truck_number'] as String? ?? '',
    odometer: (j['odometer'] as num).toInt(),
    litres: (j['litres'] as num).toDouble(),
    amount: (j['amount'] as num?)?.toDouble(),
    rate: (j['rate'] as num?)?.toDouble(),
    sentAt: DateTime.parse(j['sent_at'] as String).toLocal(),
    status: j['status'] as String? ?? 'Sent',
    trip: j['trip'] as String?,
    mileage: (j['mileage'] as num?)?.toDouble(),
    edited: j['edited'] as bool? ?? false,
  );
}

/// Most litres in one fill; the server checks too.
const litresMax = 1000;

/// Highest diesel rate per litre; the server checks too.
const rateMax = 500;

/// Most rupees on one diesel bill; the server checks too.
const amountMax = 300000;

/// A typed km more than this above the truck's last reading is likely an extra digit.
const fuelKmJump = 2000;

abstract class FuelService {
  Future<FuelTrucks> trucks();

  /// The fills this driver sent, newest first.
  Future<List<FuelFill>> fills();

  /// Sends a fill: the rate, km, litres and bill amount, and the paths of the three photos.
  Future<FuelFill> addFill({
    required int truckId,
    required int km,
    required double litres,
    required double amount,
    required double rate,
    required String odometerPhoto,
    required String pumpPhoto,
    required String billPhoto,
  });
}

class BackendFuelService implements FuelService {
  BackendFuelService({required this.token, this.fluid = Fluid.diesel, http.Client? client, String? baseUrl})
    : _client = client ?? http.Client(),
      _base = (baseUrl ?? kApiBaseUrl).replaceAll(RegExp(r'/+$'), '');

  final String token;
  final Fluid fluid;
  bool get _blue => fluid == Fluid.adblue;
  final http.Client _client;
  final String _base;

  Never _fail(http.Response res, String failure) {
    if (res.statusCode == 401) throw TripProblem(tr('Please log in again.'), loggedOut: true);
    String? detail;
    try {
      final d = (jsonDecode(res.body) as Map<String, dynamic>)['detail'];
      if (d is String) detail = trServer(d);
    } catch (_) {}
    throw TripProblem(detail ?? '$failure (${res.statusCode}).');
  }

  Future<dynamic> _get(String path, String failure) async {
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
    if (res.statusCode != 200) _fail(res, failure);
    return jsonDecode(res.body);
  }

  @override
  Future<FuelTrucks> trucks() async {
    final body = await _get('${fluid.path}/trucks', tr("Couldn't load the trucks")) as Map<String, dynamic>;
    return FuelTrucks(
      trucks: [for (final t in body['trucks'] as List? ?? const []) FuelTruck.fromJson(t as Map<String, dynamic>)],
      ownTruckId: (body['own_truck_id'] as num?)?.toInt(),
    );
  }

  @override
  Future<List<FuelFill>> fills() async {
    final body =
        await _get(fluid.path, _blue ? tr("Couldn't load your AdBlue fills") : tr("Couldn't load your diesel fills"))
            as Map<String, dynamic>;
    return [for (final f in body['fills'] as List? ?? const []) FuelFill.fromJson(f as Map<String, dynamic>)];
  }

  @override
  Future<FuelFill> addFill({
    required int truckId,
    required int km,
    required double litres,
    required double amount,
    required double rate,
    required String odometerPhoto,
    required String pumpPhoto,
    required String billPhoto,
  }) async {
    final http.Response res;
    try {
      final req = http.MultipartRequest('POST', Uri.parse('$_base/driver-app${fluid.path}'))
        ..headers['Authorization'] = 'Bearer $token'
        ..fields['truck_id'] = '$truckId'
        ..fields['km'] = '$km'
        ..fields['litres'] = litresText(litres)
        ..fields['amount'] = litresText(amount)
        ..fields['rate'] = litresText(rate);
      req.files.add(await http.MultipartFile.fromPath('odometer_photo', odometerPhoto));
      req.files.add(await http.MultipartFile.fromPath('pump_photo', pumpPhoto));
      req.files.add(await http.MultipartFile.fromPath('bill_photo', billPhoto));
      res = await http.Response.fromStream(await _client.send(req).timeout(const Duration(seconds: 120)));
    } on TimeoutException {
      throw TripProblem(
        _blue
            ? tr('The server is taking too long. Check your AdBlue fills, then try again.')
            : tr('The server is taking too long. Check your diesel fills, then try again.'),
      );
    } on Exception {
      throw TripProblem(tr("Can't reach the server. Check your internet and try again."));
    }
    if (res.statusCode != 201) {
      _fail(res, _blue ? tr("Couldn't send the AdBlue fill") : tr("Couldn't send the diesel fill"));
    }
    return FuelFill.fromJson(jsonDecode(res.body) as Map<String, dynamic>);
  }
}

/// "210.5" / "210" - litres (or rupees) without a needless ".0".
String litresText(double litres) => litres == litres.roundToDouble()
    ? litres.toStringAsFixed(0)
    : litres.toStringAsFixed(2).replaceAll(RegExp(r'0$'), '');

/// USE_BACKEND=false: two sample trucks; fills stay on the phone until the app closes.
class DemoFuelService implements FuelService {
  DemoFuelService({this.fluid = Fluid.diesel});

  final Fluid fluid;

  final _fills = <FuelFill>[];

  @override
  Future<FuelTrucks> trucks() async => FuelTrucks(
    trucks: [
      FuelTruck(
        id: 1,
        number: 'TN69AP3350',
        lastKm: 1044675,
        lastFillKm: 1044675,
        lastFillDate: DateTime(2026, 12, 12),
        avgKmpl: fluid == Fluid.diesel ? 3.4 : null,
        rate: fluid == Fluid.adblue ? 81.5 : null,
        rateFrom: fluid == Fluid.adblue ? 'maker:BHARAT BENZ' : null,
      ),
      FuelTruck(id: 2, number: 'TN69BK1234', lastKm: 523400),
    ],
    ownTruckId: 1,
  );

  @override
  Future<List<FuelFill>> fills() async => List.of(_fills.reversed);

  @override
  Future<FuelFill> addFill({
    required int truckId,
    required int km,
    required double litres,
    required double amount,
    required double rate,
    required String odometerPhoto,
    required String pumpPhoto,
    required String billPhoto,
  }) async {
    final truck = (await trucks()).trucks.firstWhere((t) => t.id == truckId);
    final fill = FuelFill(
      id: _fills.length + 1,
      truckNumber: truck.number,
      odometer: km,
      litres: litres,
      amount: amount,
      rate: rate,
      sentAt: DateTime.now(),
      status: 'Sent',
    );
    _fills.add(fill);
    return fill;
  }
}
