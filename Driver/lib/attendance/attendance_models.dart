/// Driver attendance, shaped like the ERP's (backend models.DriverAttendance /
/// schemas.DriverAttendanceOut), so the app and the server speak the same
/// language once they're connected. One record per driver per day.
library;

/// The ERP's attendance statuses, with the exact text the server uses.
enum AttendanceStatus {
  present('Present'),
  absent('Absent'),
  onLeave('On Leave'),
  notMarked('Not Marked'),
  onTrip('On Trip'),
  onHalt('On Halt'),
  leave('Leave'),
  onWorkshop('On Workshop');

  const AttendanceStatus(this.serverValue);

  /// The text stored on the server ("On Trip", ...).
  final String serverValue;

  static AttendanceStatus fromServer(String? value) =>
      AttendanceStatus.values.firstWhere((s) => s.serverValue == value, orElse: () => AttendanceStatus.notMarked);

  bool get isMarked => this != AttendanceStatus.notMarked;
}

/// One day's attendance for one driver.
/// A spot on the map, as the phone's GPS gave it.
class MarkLocation {
  const MarkLocation(this.latitude, this.longitude, {this.accuracyMeters});
  final double latitude;
  final double longitude;
  final double? accuracyMeters;
}

class DriverAttendance {
  const DriverAttendance({
    this.id,
    required this.driverId,
    required this.date,
    this.status = AttendanceStatus.notMarked,
    this.checkInTime,
    this.markedAt,
    this.containerSpecification,
    this.workshopAdvance,
    this.photoPath,
    this.latitude,
    this.longitude,
    this.accuracyMeters,
    this.tripUnderWay = true,
    this.changedByOffice = false,
  });

  /// The server's record id; null until it's saved.
  final int? id;

  /// The driver's code, e.g. CGI-D001.
  final String driverId;

  /// The day (date only).
  final DateTime date;

  final AttendanceStatus status;

  /// "HH:mm", as the ERP stores it.
  final String? checkInTime;

  /// When it was marked.
  final DateTime? markedAt;

  /// The vehicle type for Cleaner Batta days (same values as a trip's
  /// Container Specification).
  final String? containerSpecification;

  /// The advance given on an On Workshop day.
  final double? workshopAdvance;

  /// The selfie taken with the front camera when marking (a file on the
  /// phone for now; the server will hold it once that's built).
  final String? photoPath;

  /// Where the driver was when marking (from the phone's GPS).
  final double? latitude;
  final double? longitude;

  /// How sure the phone is of that spot, in metres.
  final double? accuracyMeters;

  /// A trip is under way: On Halt can be picked only then (from the server;
  /// true on the phone-only demo service).
  final bool tripUnderWay;

  /// The driver marked it in the app and the office changed it afterwards.
  final bool changedByOffice;

  /// Not marked yet for [date].
  factory DriverAttendance.empty(String driverId, DateTime date) =>
      DriverAttendance(driverId: driverId, date: DateTime(date.year, date.month, date.day));

  factory DriverAttendance.fromJson(Map<String, dynamic> json) => DriverAttendance(
    id: json['id'] as int?,
    driverId: json['driver_id'] as String,
    date: DateTime.parse(json['date'] as String),
    status: AttendanceStatus.fromServer(json['status'] as String?),
    checkInTime: json['check_in_time'] as String?,
    markedAt: json['marked_at'] == null ? null : DateTime.parse(json['marked_at'] as String),
    containerSpecification: json['container_specification'] as String?,
    workshopAdvance: (json['workshop_advance'] as num?)?.toDouble(),
    photoPath: json['photo_path'] as String?,
    latitude: (json['latitude'] as num?)?.toDouble(),
    longitude: (json['longitude'] as num?)?.toDouble(),
    accuracyMeters: (json['accuracy_m'] as num?)?.toDouble(),
  );

  Map<String, dynamic> toJson() => {
    if (id != null) 'id': id,
    'driver_id': driverId,
    'date': _isoDate(date),
    'status': status.serverValue,
    if (checkInTime != null) 'check_in_time': checkInTime,
    if (markedAt != null) 'marked_at': markedAt!.toIso8601String(),
    if (containerSpecification != null) 'container_specification': containerSpecification,
    if (workshopAdvance != null) 'workshop_advance': workshopAdvance,
    if (photoPath != null) 'photo_path': photoPath,
    if (latitude != null) 'latitude': latitude,
    if (longitude != null) 'longitude': longitude,
    if (accuracyMeters != null) 'accuracy_m': accuracyMeters,
  };

  DriverAttendance copyWith({
    int? id,
    AttendanceStatus? status,
    String? checkInTime,
    DateTime? markedAt,
    String? containerSpecification,
    double? workshopAdvance,
    String? photoPath,
    double? latitude,
    double? longitude,
    double? accuracyMeters,
    bool? tripUnderWay,
    bool? changedByOffice,
  }) => DriverAttendance(
    id: id ?? this.id,
    driverId: driverId,
    date: date,
    status: status ?? this.status,
    checkInTime: checkInTime ?? this.checkInTime,
    markedAt: markedAt ?? this.markedAt,
    containerSpecification: containerSpecification ?? this.containerSpecification,
    workshopAdvance: workshopAdvance ?? this.workshopAdvance,
    photoPath: photoPath ?? this.photoPath,
    latitude: latitude ?? this.latitude,
    longitude: longitude ?? this.longitude,
    accuracyMeters: accuracyMeters ?? this.accuracyMeters,
    tripUnderWay: tripUnderWay ?? this.tripUnderWay,
    changedByOffice: changedByOffice ?? this.changedByOffice,
  );
}

String _isoDate(DateTime d) =>
    '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
