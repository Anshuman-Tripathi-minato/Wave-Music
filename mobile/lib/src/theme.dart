import 'package:flutter/material.dart';

import 'wave_controller.dart';

class WaveColors {
  static const bg = Color(0xFF070912);
  static const card = Color(0xFF121729);
  static const line = Color(0xFF232B47);
  static const text = Color(0xFFE8ECFF);
  static const muted = Color(0xFF8D96B8);
  static const cyan = Color(0xFF19D3FF);
  static const blue = Color(0xFF2F7BFF);
  static const violet = Color(0xFF8A3CFF);
  static const ok = Color(0xFF2FD38A);
  static const warn = Color(0xFFFFB547);
  static const bad = Color(0xFFFF5A6E);
  static const gradient = LinearGradient(colors: [cyan, blue, violet]);
}

ThemeData waveTheme() {
  final base = ThemeData.dark(useMaterial3: true);
  return base.copyWith(
    scaffoldBackgroundColor: WaveColors.bg,
    colorScheme: const ColorScheme.dark(
      primary: WaveColors.blue,
      secondary: WaveColors.cyan,
      surface: WaveColors.card,
      error: WaveColors.bad,
    ),
    cardTheme: CardThemeData(
      color: WaveColors.card,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16), side: const BorderSide(color: WaveColors.line)),
      elevation: 0,
    ),
    appBarTheme: const AppBarTheme(backgroundColor: WaveColors.bg, elevation: 0, centerTitle: true),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: const Color(0xFF0D1120),
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: const BorderSide(color: WaveColors.line)),
      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: const BorderSide(color: WaveColors.line)),
    ),
    sliderTheme: const SliderThemeData(activeTrackColor: WaveColors.blue, thumbColor: WaveColors.cyan),
  );
}

/// Makes the controller available to every screen.
class WaveScope extends InheritedNotifier<WaveController> {
  const WaveScope({super.key, required WaveController controller, required super.child}) : super(notifier: controller);

  static WaveController of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<WaveScope>()!.notifier!;
}

class GradientButton extends StatelessWidget {
  final String label;
  final VoidCallback? onPressed;
  final IconData? icon;
  const GradientButton({super.key, required this.label, this.onPressed, this.icon});

  @override
  Widget build(BuildContext context) {
    return Opacity(
      opacity: onPressed == null ? 0.5 : 1,
      child: DecoratedBox(
        decoration: BoxDecoration(gradient: WaveColors.gradient, borderRadius: BorderRadius.circular(14)),
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            borderRadius: BorderRadius.circular(14),
            onTap: onPressed,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 16, horizontal: 20),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  if (icon != null) ...[Icon(icon, color: Colors.white), const SizedBox(width: 8)],
                  Text(label, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: Colors.white)),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class WaveLogo extends StatelessWidget {
  final double width;
  const WaveLogo({super.key, this.width = 280});
  @override
  Widget build(BuildContext context) => Image.asset('assets/logo-wide.webp', width: width, semanticLabel: 'Wave Music');
}
