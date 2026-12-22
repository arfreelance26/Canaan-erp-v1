import 'dart:ui' show ImageFilter;

import 'package:flutter/material.dart';

import 'motion.dart';
import 'theme.dart';

/// One tab in the bottom bar.
class GlassNavItem {
  const GlassNavItem({required this.icon, required this.selectedIcon, required this.label});
  final IconData icon;
  final IconData selectedIcon;
  final String label;
}

/// The bottom bar as a floating pane of frosted glass (user, 2026-12-21):
/// the page shows through, blurred; a soft gold pill glides to the picked tab
/// with a little spring. The Scaffold must use extendBody: true, and each tab
/// leaves MediaQuery.paddingOf(context).bottom free at the end of its list.
class GlassNavBar extends StatelessWidget {
  const GlassNavBar({super.key, required this.index, required this.items, required this.onTap});

  final int index;
  final List<GlassNavItem> items;
  final ValueChanged<int> onTap;

  static const double height = 68;

  @override
  Widget build(BuildContext context) {
    final inset = MediaQuery.viewPaddingOf(context).bottom;
    final radius = BorderRadius.circular(28);
    return Padding(
      padding: EdgeInsets.fromLTRB(14, 0, 14, inset > 0 ? inset : 12),
      child: DecoratedBox(
        // A soft shadow lifts the pane off the page.
        decoration: BoxDecoration(
          borderRadius: radius,
          boxShadow: [
            BoxShadow(color: kNavy.withValues(alpha: 0.10), blurRadius: 28, offset: const Offset(0, 10)),
            BoxShadow(color: kNavy.withValues(alpha: 0.04), blurRadius: 4, offset: const Offset(0, 1)),
          ],
        ),
        child: ClipRRect(
          borderRadius: radius,
          child: BackdropFilter(
            filter: ImageFilter.blur(sigmaX: 22, sigmaY: 22),
            child: Container(
              height: height,
              decoration: BoxDecoration(
                borderRadius: radius,
                // Milky glass: brighter at the top, like light on a curved pane.
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: [Colors.white.withValues(alpha: 0.80), const Color(0xFFF2F4F8).withValues(alpha: 0.62)],
                ),
                border: Border.all(color: Colors.white.withValues(alpha: 0.85)),
              ),
              child: LayoutBuilder(
                builder: (context, box) {
                  final slot = box.maxWidth / items.length;
                  return Stack(
                    children: [
                      // A thin sheen along the top edge.
                      Positioned(
                        top: 0,
                        left: 24,
                        right: 24,
                        height: 1.2,
                        child: DecoratedBox(
                          decoration: BoxDecoration(
                            gradient: LinearGradient(
                              colors: [
                                Colors.white.withValues(alpha: 0),
                                Colors.white,
                                Colors.white.withValues(alpha: 0),
                              ],
                            ),
                          ),
                        ),
                      ),
                      // The gold pill under the picked tab.
                      AnimatedPositioned(
                        duration: Motion.page,
                        curve: Motion.spring,
                        left: slot * index + 7,
                        width: slot - 14,
                        top: 8,
                        bottom: 8,
                        child: DecoratedBox(
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(20),
                            gradient: LinearGradient(
                              begin: Alignment.topCenter,
                              end: Alignment.bottomCenter,
                              colors: [kGold.withValues(alpha: 0.16), kGold.withValues(alpha: 0.28)],
                            ),
                            border: Border.all(color: kGold.withValues(alpha: 0.30)),
                            boxShadow: [
                              BoxShadow(
                                color: kGold.withValues(alpha: 0.18),
                                blurRadius: 12,
                                offset: const Offset(0, 3),
                              ),
                            ],
                          ),
                        ),
                      ),
                      Row(
                        children: [
                          for (final (i, item) in items.indexed)
                            Expanded(
                              child: _Tab(item: item, selected: i == index, onTap: () => onTap(i), index: i),
                            ),
                        ],
                      ),
                    ],
                  );
                },
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _Tab extends StatelessWidget {
  const _Tab({required this.item, required this.selected, required this.onTap, required this.index});

  final GlassNavItem item;
  final bool selected;
  final VoidCallback onTap;
  final int index;

  @override
  Widget build(BuildContext context) {
    final color = selected ? kNavy : kNavy.withValues(alpha: 0.55);
    return Semantics(
      button: true,
      selected: selected,
      label: item.label,
      excludeSemantics: true,
      child: GestureDetector(
        key: Key('nav-$index'),
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            AnimatedSwitcher(
              duration: Motion.quick,
              transitionBuilder: (child, a) => ScaleTransition(
                scale: Tween<double>(begin: 0.8, end: 1).animate(CurvedAnimation(parent: a, curve: Motion.spring)),
                child: FadeTransition(opacity: a, child: child),
              ),
              child: Icon(selected ? item.selectedIcon : item.icon, key: ValueKey(selected), size: 24, color: color),
            ),
            const SizedBox(height: 3),
            AnimatedDefaultTextStyle(
              duration: Motion.quick,
              style: TextStyle(fontSize: 11.5, color: color, fontWeight: selected ? FontWeight.w700 : FontWeight.w500),
              child: Text(item.label, maxLines: 1, overflow: TextOverflow.ellipsis),
            ),
          ],
        ),
      ),
    );
  }
}
