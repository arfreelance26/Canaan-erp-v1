import 'attendance/attendance_service.dart';
import 'attendance/month_service.dart';
import 'auth/auth_service.dart';
import 'config.dart';
import 'documents/documents_service.dart';
import 'fuel/fuel_service.dart';
import 'trips/expenses_service.dart';
import 'trips/odometer_store.dart';
import 'trips/trip_service.dart';

/// Everything the logged-in screens fetch from, for one login. Built by
/// [buildAppServices] from the USE_BACKEND switch; tests pass fakes.
class AppServices {
  const AppServices({
    required this.trips,
    required this.documents,
    required this.attendance,
    required this.odometer,
    required this.expenses,
    FuelService? fuel,
    FuelService? adblue,
    AttendanceService? today,
  }) : _fuel = fuel,
       _adblue = adblue,
       _today = today;

  final TripService trips;
  final DocumentsService documents;

  /// The office's attendance marks, month by month (the Attendance button).
  final MonthAttendanceService attendance;

  /// Odometer readings given when starting a trip: kept on the phone for now.
  final OdometerStore odometer;

  /// Update Expenses on a Started trip.
  final ExpensesService expenses;

  /// The Fuel tab's diesel fills (a demo one when not given, as in older tests).
  /// Today's mark on the Dashboard card (one per login, so it survives rebuilds).
  final AttendanceService? _today;
  AttendanceService get today => _today ?? _demoToday;

  final FuelService? _fuel;
  FuelService get fuel => _fuel ?? _demoFuel;

  /// The AdBlue tab's fills: the same flow as diesel (user, 2026-12-20).
  final FuelService? _adblue;
  FuelService get adblue => _adblue ?? _demoAdBlue;
}

AppServices buildAppServices(DriverSession session) => kUseBackend
    ? AppServices(
        trips: BackendTripService(token: session.token),
        documents: BackendDocumentsService(token: session.token),
        attendance: BackendMonthAttendanceService(token: session.token),
        odometer: FileOdometerStore(),
        expenses: BackendExpensesService(token: session.token),
        fuel: BackendFuelService(token: session.token),
        adblue: BackendFuelService(token: session.token, fluid: Fluid.adblue),
        today: BackendAttendanceService(token: session.token),
      )
    : AppServices(
        trips: const DemoTripService(),
        documents: const DemoDocumentsService(),
        attendance: const DemoMonthAttendanceService(),
        odometer: FileOdometerStore(),
        expenses: DemoExpensesService(),
        fuel: _demoFuel,
        adblue: _demoAdBlue,
      );

final _demoFuel = DemoFuelService();
final _demoToday = LocalAttendanceService();
final _demoAdBlue = DemoFuelService(fluid: Fluid.adblue);
