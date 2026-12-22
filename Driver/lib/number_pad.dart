import 'package:flutter/material.dart';

import 'l10n.dart';
import 'motion.dart';
import 'theme.dart';

// Our own big number keypad (user, 2026-12-20) instead of the phone's
// keyboard: used by Fill Diesel / AdBlue and Start / Complete Trip.

const _muted = Color(0xFF6B7280);
const _line = Color(0xFFE6E9EF);
const _soft = Color(0xFFF4F6F9);

/// What a box holds after [key] ("0"-"9", "." or "⌫") is pressed, or null
/// when the key changes nothing. [decimals]: "." is allowed, at most 2 places.
String? typeOnPad(String text, String key, {required bool decimals, required int maxLength}) {
  String next;
  if (key == '⌫') {
    if (text.isEmpty) return null;
    next = text.substring(0, text.length - 1);
  } else if (key == '.') {
    if (!decimals || text.contains('.')) return null; // whole numbers; one point only
    next = text.isEmpty ? '0.' : '$text.';
  } else {
    if (text.contains('.') && text.split('.').last.length >= 2) return null; // at most 2 decimals
    next = text == '0' ? key : '$text$key';
  }
  return next.length > maxLength ? null : next;
}

/// A number box: shows the typed number (with a cursor while the keypad is on
/// it) or the hint. Tapping it opens the keypad: no phone keyboard.
class NumberBox extends StatelessWidget {
  const NumberBox({
    super.key,
    required this.tapKey,
    required this.text,
    required this.hint,
    required this.active,
    required this.onTap,
    this.prefix,
    this.suffix = '',
  });

  final Key tapKey;
  final String text;
  final String hint;
  final bool active;
  final VoidCallback? onTap; // null: can't be changed now (sending)
  final String? prefix;
  final String suffix;

  @override
  Widget build(BuildContext context) {
    const big = TextStyle(fontSize: 22, fontWeight: FontWeight.w700, color: kNavy);
    return Material(
      color: _soft,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: active ? kNavy : _line, width: active ? 1.6 : 1),
      ),
      child: InkWell(
        key: tapKey,
        borderRadius: BorderRadius.circular(14),
        onTap: onTap,
        child: SizedBox(
          height: 62,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Row(
              children: [
                if (prefix != null) Text(prefix!, style: big),
                if (text.isEmpty && !active)
                  Expanded(
                    child: Text(
                      hint,
                      style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w400, color: Color(0xFFB4BCC8)),
                    ),
                  )
                else
                  Expanded(
                    child: Row(
                      children: [
                        Flexible(
                          child: Text(text, style: big.copyWith(letterSpacing: notEnglish ? 0 : 1)),
                        ),
                        if (active)
                          Container(width: 2, height: 26, margin: const EdgeInsets.only(left: 2), color: kNavy),
                      ],
                    ),
                  ),
                if (suffix.isNotEmpty) Text(suffix, style: const TextStyle(fontSize: 16, color: _muted)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// The keypad: 1-9, 0, "." (only with [decimals]), ⌫, then NEXT (the next
/// box) or DONE ([last]). [onKey] gets the label, or "next".
class NumberPad extends StatelessWidget {
  const NumberPad({super.key, required this.decimals, required this.last, required this.onKey});

  final bool decimals;
  final bool last;
  final ValueChanged<String> onKey;

  @override
  Widget build(BuildContext context) {
    final rows = [
      ['1', '2', '3'],
      ['4', '5', '6'],
      ['7', '8', '9'],
      [decimals ? '.' : '', '0', '⌫'],
    ];
    return Container(
      key: const Key('fuel-keypad'),
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
      decoration: const BoxDecoration(
        color: Colors.white,
        border: Border(top: BorderSide(color: _line)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final row in rows)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Row(
                children: [
                  for (var i = 0; i < row.length; i++) ...[
                    if (i > 0) const SizedBox(width: 8),
                    Expanded(child: row[i].isEmpty ? const SizedBox(height: 56) : _key(row[i])),
                  ],
                ],
              ),
            ),
          Pressable(
            child: SizedBox(
              width: double.infinity,
              height: 54,
              child: FilledButton(
                key: const Key('fkey-next'),
                onPressed: () => onKey('next'),
                style: FilledButton.styleFrom(backgroundColor: kNavy, shape: const StadiumBorder()),
                child: Swap(
                  alignment: Alignment.center,
                  child: Text(
                    last ? tr('DONE') : tr('NEXT'),
                    key: ValueKey(last),
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, letterSpacing: notEnglish ? 0 : 1.2),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _key(String label) => Pressable(
    scale: 0.9,
    child: Material(
      color: _soft,
      borderRadius: BorderRadius.circular(16),
      child: InkWell(
        key: Key('fkey-$label'),
        borderRadius: BorderRadius.circular(16),
        onTap: () => onKey(label),
        child: SizedBox(
          height: 56,
          child: Center(
            child: label == '⌫'
                ? const Icon(Icons.backspace_outlined, color: kNavy, size: 26)
                : Text(
                    label,
                    style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w700, color: kNavy),
                  ),
          ),
        ),
      ),
    ),
  );
}

/// The bottom of a page: the keypad rises in place of [button] while a box is
/// being typed into ([pad] not null) and sinks back; the form above makes room
/// smoothly (user, 2026-12-20).
class PadOrButton extends StatelessWidget {
  const PadOrButton({super.key, required this.pad, required this.button});

  final Widget? pad;
  final Widget button; // give it a key, e.g. ValueKey('send')

  @override
  Widget build(BuildContext context) => SmoothSize(
    alignment: Alignment.bottomCenter,
    child: AnimatedSwitcher(
      duration: Motion.medium,
      reverseDuration: const Duration(milliseconds: 160),
      switchInCurve: Motion.curve,
      switchOutCurve: Curves.easeIn,
      layoutBuilder: (current, previous) => Stack(alignment: Alignment.bottomCenter, children: [...previous, ?current]),
      transitionBuilder: (child, a) => FadeTransition(
        opacity: a,
        child: SlideTransition(
          position: Tween(begin: const Offset(0, 0.25), end: Offset.zero).animate(a),
          child: child,
        ),
      ),
      child: pad ?? button,
    ),
  );
}
