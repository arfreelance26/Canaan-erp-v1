// How the app shows a driver's name. Names in "Our Drivers" are saved in
// capitals with initials and a code: "RAMESH R - 3350", "D. MANUEL".

/// "MANUEL" -> "Manuel"; a mixed-case word ("McDonald") is left alone.
String _tidyCase(String word) {
  final allCaps = word == word.toUpperCase() && word != word.toLowerCase();
  final allLower = word == word.toLowerCase() && word != word.toUpperCase();
  if (!allCaps && !allLower) return word;
  return word[0].toUpperCase() + word.substring(1).toLowerCase();
}

List<String> _words(String fullName) =>
    fullName.split(RegExp(r'[\s.,\-–/]+')).where((w) => w.isNotEmpty && !RegExp(r'\d').hasMatch(w)).toList();

/// What to call them in the greeting: the first word that isn't an initial,
/// in Title case ("RAMESH R - 3350" -> "Ramesh"). Same rule as the ERP
/// website's greeting (frontend/src/lib/call-name.ts), plus codes skipped.
String callName(String fullName) {
  final words = _words(fullName);
  if (words.isEmpty) return fullName.trim();
  return _tidyCase(words.firstWhere((w) => w.length > 1, orElse: () => words.first));
}

/// The whole name without the code, tidied: "RAMESH R - 3350" -> "Ramesh R".
String displayName(String fullName) {
  final words = _words(fullName);
  if (words.isEmpty) return fullName.trim();
  return words.map((w) => w.length > 1 ? _tidyCase(w) : w.toUpperCase()).join(' ');
}
