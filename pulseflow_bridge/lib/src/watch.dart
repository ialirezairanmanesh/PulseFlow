/// Host-side watchdog for an Android app process.
///
/// Everything runs on the host over ADB: the app is never instrumented, no VM
/// Service calls are made and no isolate is asked to evaluate anything. The
/// measurement therefore cannot change what it measures, which is what makes it
/// usable for "the app slowly gets heavier and then dies" investigations on
/// release builds and weak devices.
///
/// Sampling strategy:
/// - every [WatchOptions.interval]: `/proc/<pid>/statm` + `/proc/<pid>/status`
///   (RSS, peak RSS, threads) — a few hundred bytes, milliseconds on device.
/// - every [WatchOptions.detailEvery] ticks: `dumpsys meminfo <pid>` for the
///   Java/Native/Graphics/Code breakdown (heavier, so it is rate-limited).
/// - continuously: `logcat` for crashes, ANRs, LMK kills and Dart OOMs.
library;

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

/// Default Android page size used when `statm` is parsed without a probe.
const int kDefaultPageSize = 4096;

/// Inputs for a [WatchSession].
class WatchOptions {
  WatchOptions({
    required this.package,
    this.serial,
    this.interval = const Duration(seconds: 2),
    this.detailEvery = 15,
    this.warmup = const Duration(seconds: 20),
    this.duration,
    this.out,
    this.launch = false,
    this.waitForStart = const Duration(minutes: 2),
    this.logcat = true,
    this.adb = 'adb',
  });

  /// Android package name, e.g. `com.example.myapp`.
  final String package;

  /// ADB serial (`adb devices`). When null the only connected device is used.
  final String? serial;

  /// Light sample cadence.
  final Duration interval;

  /// Attach `dumpsys meminfo` every N light samples (0 disables it).
  final int detailEvery;

  /// Start-up window dropped from the trend: a cold start ramps RSS by design.
  final Duration warmup;

  /// Stop after this long. Null watches until Ctrl+C.
  final Duration? duration;

  /// JSONL report path. Defaults to `./.pulseflow-watch/<package>-<ts>.jsonl`.
  final String? out;

  /// Launch the app before watching (`monkey -p ... LAUNCHER`).
  final bool launch;

  /// How long to wait for the process to appear. [Duration.zero] waits forever.
  final Duration waitForStart;

  /// Capture and classify logcat crash/ANR/LMK lines.
  final bool logcat;

  /// ADB executable (override with the `ADB` env var).
  final String adb;
}

/// One `/proc/<pid>` reading.
class ProcSnapshot {
  const ProcSnapshot({
    required this.residentBytes,
    required this.virtualBytes,
    required this.peakResidentBytes,
    required this.threads,
  });

  final int residentBytes;
  final int virtualBytes;
  final int peakResidentBytes;
  final int threads;

  Map<String, Object?> toJson() => <String, Object?>{
        'rssMb': _mb(residentBytes),
        'peakRssMb': _mb(peakResidentBytes),
        'vsizeMb': _mb(virtualBytes),
        'threads': threads,
      };
}

/// `dumpsys meminfo <pid>` summary (all optional — depends on the ROM).
class MeminfoSummary {
  const MeminfoSummary({
    this.totalPssKb,
    this.totalRssKb,
    this.buckets = const <String, int>{},
    this.views,
    this.activities,
  });

  final int? totalPssKb;
  final int? totalRssKb;

  /// App Summary rows: Java Heap, Native Heap, Code, Stack, Graphics,
  /// Private Other, System (KiB).
  final Map<String, int> buckets;
  final int? views;
  final int? activities;

  int kb(String bucket) => buckets[bucket] ?? 0;

  Map<String, Object?> toJson() => <String, Object?>{
        if (totalPssKb != null) 'pssMb': _mb(totalPssKb! * 1024),
        if (totalRssKb != null) 'meminfoRssMb': _mb(totalRssKb! * 1024),
        if (buckets.isNotEmpty)
          'bucketsMb': <String, double>{
            for (final MapEntry<String, int> e in buckets.entries)
              e.key: _mb(e.value * 1024),
          },
        if (views != null) 'views': views,
        if (activities != null) 'activities': activities,
      };
}

/// Parses the combined `cat /proc/<pid>/statm /proc/<pid>/status` output.
///
/// `statm` has no labels, so it is recognised as the first 7-integer line.
ProcSnapshot? parseProc(String raw, {int pageSize = kDefaultPageSize}) {
  int? rssPages;
  int? sizePages;
  int? vmRssKb;
  int? vmHwmKb;
  int? vmSizeKb;
  var threads = 0;

  for (final String line in const LineSplitter().convert(raw)) {
    final String trimmed = line.trim();
    if (trimmed.isEmpty) continue;

    if (rssPages == null && _statmLine.hasMatch(trimmed)) {
      final List<String> parts = trimmed.split(RegExp(r'\s+'));
      sizePages = int.tryParse(parts[0]);
      rssPages = int.tryParse(parts[1]);
      continue;
    }
    if (trimmed.startsWith('VmRSS:')) {
      vmRssKb = _firstInt(trimmed);
    } else if (trimmed.startsWith('VmHWM:')) {
      vmHwmKb = _firstInt(trimmed);
    } else if (trimmed.startsWith('VmSize:')) {
      vmSizeKb = _firstInt(trimmed);
    } else if (trimmed.startsWith('Threads:')) {
      threads = _firstInt(trimmed) ?? 0;
    }
  }

  final int? resident = vmRssKb != null
      ? vmRssKb * 1024
      : (rssPages != null ? rssPages * pageSize : null);
  if (resident == null) return null;
  final int virtual = vmSizeKb != null
      ? vmSizeKb * 1024
      : (sizePages != null ? sizePages * pageSize : 0);

  return ProcSnapshot(
    residentBytes: resident,
    virtualBytes: virtual,
    peakResidentBytes: vmHwmKb != null ? vmHwmKb * 1024 : resident,
    threads: threads,
  );
}

final RegExp _statmLine = RegExp(r'^\d+(\s+\d+){6}$');

/// Parses `dumpsys meminfo <pid>` into the App Summary rows plus PSS/RSS.
MeminfoSummary parseMeminfo(String raw) {
  int? totalPssKb;
  int? totalRssKb;
  int? views;
  int? activities;
  final Map<String, int> buckets = <String, int>{};

  for (final String line in const LineSplitter().convert(raw)) {
    if (line.contains('TOTAL PSS')) {
      totalPssKb = _intAfter(line, 'TOTAL PSS:');
      totalRssKb = _intAfter(line, 'TOTAL RSS:');
      continue;
    }
    final RegExpMatch? bucket = _summaryRow.firstMatch(line);
    if (bucket != null) {
      final int? value = int.tryParse(bucket.group(2)!);
      if (value != null) buckets[bucket.group(1)!] = value;
      continue;
    }
    final RegExpMatch? viewsMatch = _viewsRow.firstMatch(line);
    if (viewsMatch != null) {
      views = int.tryParse(viewsMatch.group(1)!);
      continue;
    }
    final RegExpMatch? activitiesMatch = _activitiesRow.firstMatch(line);
    if (activitiesMatch != null) {
      activities = int.tryParse(activitiesMatch.group(1)!);
    }
  }

  return MeminfoSummary(
    totalPssKb: totalPssKb,
    totalRssKb: totalRssKb,
    buckets: buckets,
    views: views,
    activities: activities,
  );
}

final RegExp _summaryRow = RegExp(
  r'^\s*(Java Heap|Native Heap|Code|Stack|Graphics|Private Other|System):\s+(\d+)',
);
final RegExp _viewsRow = RegExp(r'^\s*Views:\s+(\d+)');
final RegExp _activitiesRow = RegExp(r'Activities:\s+(\d+)');

/// Keeps only crash-buffer lines from the last [within].
///
/// Android timestamps crash-buffer lines as `MM-DD HH:MM:SS.mmm` (no year), so
/// old crashes from earlier sessions would otherwise be reported as if they had
/// just happened. Lines without a timestamp inherit the previous verdict.
List<String> recentCrashLines(
  String raw, {
  Duration within = const Duration(minutes: 10),
  DateTime? now,
}) {
  final DateTime reference = now ?? DateTime.now();
  final DateTime cutoff = reference.subtract(within);
  final List<String> kept = <String>[];
  var keepCurrent = false;

  for (final String line in const LineSplitter().convert(raw)) {
    if (line.trim().isEmpty) continue;
    final RegExpMatch? match = _logTimestamp.firstMatch(line);
    if (match != null) {
      var stamp = DateTime(
        reference.year,
        int.parse(match.group(1)!),
        int.parse(match.group(2)!),
        int.parse(match.group(3)!),
        int.parse(match.group(4)!),
        int.parse(match.group(5)!),
        int.parse(match.group(6)!),
      );
      if (stamp.isAfter(reference.add(const Duration(days: 1)))) {
        stamp = DateTime(
          reference.year - 1,
          stamp.month,
          stamp.day,
          stamp.hour,
          stamp.minute,
          stamp.second,
          stamp.millisecond,
        );
      }
      keepCurrent = stamp.isAfter(cutoff);
    }
    if (keepCurrent) kept.add(line);
  }
  return kept;
}

final RegExp _logTimestamp =
    RegExp(r'^(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})');

/// Linear growth in MiB per minute across [points] (least squares).
///
/// Returns 0 when there are fewer than two points or the span is under 5s, so
/// a single sample can never be reported as a trend.
double growthMiBPerMinute(List<double> values, List<int> atMs) {
  if (values.length < 2 || values.length != atMs.length) return 0;
  final int spanMs = atMs.last - atMs.first;
  if (spanMs < 5000) return 0;

  final double meanX = atMs.reduce((int a, int b) => a + b) / atMs.length;
  final double meanY =
      values.reduce((double a, double b) => a + b) / values.length;
  var num = 0.0;
  var den = 0.0;
  for (var i = 0; i < values.length; i++) {
    final double dx = atMs[i] - meanX;
    num += dx * (values[i] - meanY);
    den += dx * dx;
  }
  if (den == 0) return 0;
  return (num / den) * 60000.0;
}

/// One recorded sample.
class WatchSample {
  WatchSample({
    required this.atMs,
    required this.pid,
    required this.proc,
    this.meminfo,
  });

  final int atMs;
  final int pid;
  final ProcSnapshot proc;
  final MeminfoSummary? meminfo;

  double get rssMb => _mb(proc.residentBytes);

  Map<String, Object?> toJson() => <String, Object?>{
        'type': 'sample',
        't': atMs,
        'pid': pid,
        ...proc.toJson(),
        if (meminfo != null) ...meminfo!.toJson(),
      };
}

/// One recorded logcat event (crash / ANR / LMK / restart / warning).
class WatchEvent {
  WatchEvent({
    required this.atMs,
    required this.kind,
    required this.message,
    this.context = const <String>[],
  });

  final int atMs;
  final String kind;
  final String message;
  final List<String> context;

  Map<String, Object?> toJson() => <String, Object?>{
        'type': 'event',
        't': atMs,
        'kind': kind,
        'message': message,
        if (context.isNotEmpty) 'context': context,
      };
}

/// Final verdict for a session.
class WatchSummary {
  WatchSummary({
    required this.options,
    required this.reportPath,
    required this.duration,
    required this.windowMs,
    required this.samples,
    required this.events,
    this.pid,
    this.startRssMb,
    this.endRssMb,
    this.peakRssMb,
    this.growthMbPerMin,
    this.bucketsDeltaMb = const <String, double>{},
  });

  final WatchOptions options;
  final String reportPath;
  final Duration duration;

  /// Span of the samples that count (warm-up excluded).
  final int windowMs;
  final int samples;
  final List<WatchEvent> events;
  final int? pid;
  final double? startRssMb;
  final double? endRssMb;
  final double? peakRssMb;
  final double? growthMbPerMin;
  final Map<String, double> bucketsDeltaMb;

  int count(String kind) =>
      events.where((WatchEvent e) => e.kind == kind).length;

  /// `crash`, `process-died`, `growing`, `flat`, `shrinking` or `inconclusive`.
  String get verdict {
    if (count('crash') + count('native-crash') + count('lmk') + count('anr') >
        0) {
      return 'crash';
    }
    if (count('process-died') > 0) return 'process-died';
    if (windowMs < 30000) return 'inconclusive';
    final double slope = growthMbPerMin ?? 0;
    final double total = (endRssMb ?? 0) - (startRssMb ?? 0);
    if (slope >= 3 && total >= 15) return 'growing';
    if (slope <= -3) return 'shrinking';
    return 'flat';
  }

  Map<String, Object?> toJson() => <String, Object?>{
        'type': 'summary',
        'package': options.package,
        'serial': options.serial,
        'pid': pid,
        'durationMs': duration.inMilliseconds,
        'windowMs': windowMs,
        'warmupMs': options.warmup.inMilliseconds,
        'samples': samples,
        'startRssMb': startRssMb,
        'endRssMb': endRssMb,
        'peakRssMb': peakRssMb,
        'growthMbPerMin': growthMbPerMin,
        'bucketsDeltaMb': bucketsDeltaMb,
        'verdict': verdict,
        'crashes': count('crash'),
        'nativeCrashes': count('native-crash'),
        'anrs': count('anr'),
        'lmkKills': count('lmk'),
        'events': events.map((WatchEvent e) => e.toJson()).toList(),
        'report': reportPath,
      };
}

/// Runs the ADB watchdog and records a JSONL timeline plus a printed summary.
class WatchSession {
  WatchSession(this.options);

  final WatchOptions options;

  final List<WatchSample> _samples = <WatchSample>[];
  final List<WatchEvent> _events = <WatchEvent>[];
  final Queue<String> _logRing = Queue<String>();
  final List<StreamSubscription<dynamic>> _logSubs =
      <StreamSubscription<dynamic>>[];

  Process? _logcat;
  IOSink? _sink;
  int? _pid;
  int? _attachedAtMs;
  int _pidCount = 0;
  int _tick = 0;
  int _pageSize = kDefaultPageSize;
  bool _stopping = false;
  bool _warnedGrowth = false;
  final Stopwatch _clock = Stopwatch();
  int _lastEventAtMs = 0;
  String? _lastEventKey;

  /// Seconds since the session started, as `m:ss`.
  String get elapsedLabel {
    final int s = _clock.elapsed.inSeconds;
    return '${s ~/ 60}:${(s % 60).toString().padLeft(2, '0')}';
  }

  Future<WatchSummary> run() async {
    _clock.start();
    final ProcessResult? adbVersion = await _run(<String>['version']);
    if (adbVersion == null || adbVersion.exitCode != 0) {
      throw StateError(
        'adb not usable (`${options.adb} version` failed). '
        'Install Android platform-tools or set ADB=/path/to/adb.',
      );
    }
    _pageSize = await _detectPageSize();
    _sink = await _openReport();

    _log('PulseFlow watch · ${options.package}'
        '${options.serial != null ? ' @ ${options.serial}' : ''}');
    _log('  sampling every ${options.interval.inMilliseconds}ms, '
        'meminfo every ${options.detailEvery <= 0 ? 'never' : '${options.interval.inMilliseconds * options.detailEvery}ms'}, '
        'warm-up ${options.warmup.inSeconds}s excluded from the trend');
    _log('  report: ${_reportPath}');
    _log('  watching from outside the app — no VM service, no in-app probes');
    _log('');

    if (options.logcat) await _startLogcat();
    if (options.launch) await _launch();

    final Duration? duration = options.duration;
    if (duration != null) {
      unawaited(Future<void>.delayed(duration, stop));
    }

    while (!_stopping) {
      final Stopwatch tickClock = Stopwatch()..start();
      try {
        await _tickOnce();
      } catch (error) {
        _event('warning', 'sample failed: $error');
      }
      final Duration remaining = options.interval - tickClock.elapsed;
      if (remaining > Duration.zero && !_stopping) {
        await Future<void>.delayed(remaining);
      }
    }
    return await _finish();
  }

  /// Stops the loop; the summary is produced by [run].
  void stop() {
    if (_stopping) return;
    _stopping = true;
    _logcat?.kill();
  }

  Future<void> _tickOnce() async {
    if (_pid == null) {
      final int? found = await _pidOf();
      if (found == null) {
        if (_tick == 0 || _tick % 5 == 0) {
          _log('  waiting for ${options.package} to start…');
        }
        _tick += 1;
        if (options.waitForStart != Duration.zero &&
            _clock.elapsed > options.waitForStart) {
          _event('warning', '${options.package} did not start in time');
          stop();
        }
        return;
      }
      _pid = found;
      _attachedAtMs = _clock.elapsedMilliseconds;
      _warnedGrowth = false;
      _pidCount = await _pidCountOf();
      _log(
          '  attached to pid $found${_pidCount > 1 ? ' (+${_pidCount - 1} extra)' : ''}');
      _event('started', 'pid $found');
    }

    final int pid = _pid!;
    final ProcessResult? proc = await _run(<String>[
      'shell',
      'cat /proc/$pid/statm /proc/$pid/status',
    ]);
    if (proc == null || proc.exitCode != 0) {
      await _onProcessGone(pid);
      return;
    }

    final ProcSnapshot? snapshot =
        parseProc('${proc.stdout}', pageSize: _pageSize);
    // A dying process keeps its /proc entries for a moment and reports zeros.
    if (snapshot == null || snapshot.residentBytes <= 0) {
      await _onProcessGone(pid);
      return;
    }

    MeminfoSummary? meminfo;
    final bool wantDetail = !_stopping &&
        options.detailEvery > 0 &&
        _tick % options.detailEvery == 0;
    if (wantDetail) {
      final ProcessResult? detail = await _run(<String>[
        'shell',
        'dumpsys meminfo $pid',
      ], timeout: const Duration(seconds: 8));
      if (detail != null && detail.exitCode == 0) {
        final MeminfoSummary parsed = parseMeminfo('${detail.stdout}');
        if (parsed.totalPssKb != null || parsed.buckets.isNotEmpty) {
          meminfo = parsed;
        }
      }
    }

    final WatchSample sample = WatchSample(
      atMs: _clock.elapsedMilliseconds,
      pid: pid,
      proc: snapshot,
      meminfo: meminfo,
    );
    _samples.add(sample);
    _write(sample.toJson());
    _printSample(sample);
    _maybeWarnGrowth();
    _tick += 1;
  }

  Future<void> _onProcessGone(int pid) async {
    _event('process-died', 'pid $pid is gone');
    _log('');
    _log('  !! process $pid is gone after $elapsedLabel'
        '${_samples.isEmpty ? '' : ' · last rss ${_fmt(_currentRssMb)} MB'}');
    _pid = null;
    _tick = 0;

    final String crashBuffer = await _crashBuffer();
    if (crashBuffer.trim().isEmpty) return;
    final List<String> context = const LineSplitter()
        .convert(crashBuffer)
        .where((String line) => line.trim().isNotEmpty)
        .toList();
    final WatchEvent last = _events.removeLast();
    _events.add(WatchEvent(
      atMs: last.atMs,
      kind: last.kind,
      message: last.message,
      context: context,
    ));
    _log('');
    _log('  crash buffer:');
    for (final String line in context.take(12)) {
      _log('  | $line');
    }
  }

  bool get _warmingUp {
    final int? attached = _attachedAtMs;
    if (attached == null) return true;
    return _clock.elapsedMilliseconds <
        attached + options.warmup.inMilliseconds;
  }

  /// Samples inside the measured window (cold start dropped).
  List<WatchSample> get _measured {
    final int? attached = _attachedAtMs;
    if (attached == null) return const <WatchSample>[];
    final int from = attached + options.warmup.inMilliseconds;
    return _samples.where((WatchSample s) => s.atMs >= from).toList();
  }

  void _printSample(WatchSample sample) {
    final String warm = _warmingUp ? ' (warm-up)' : '';
    final String base = '[${elapsedLabel.padLeft(5)}] '
        'rss ${_fmt(sample.rssMb)} MB · thr ${sample.proc.threads}$warm';
    final MeminfoSummary? mem = sample.meminfo;
    if (mem == null) {
      _log(base);
      return;
    }
    final List<String> parts = <String>[
      if (mem.kb('Native Heap') > 0)
        'native ${_fmt(_mb(mem.kb('Native Heap') * 1024))}',
      if (mem.kb('Java Heap') > 0)
        'java ${_fmt(_mb(mem.kb('Java Heap') * 1024))}',
      if (mem.kb('Graphics') > 0) 'gfx ${_fmt(_mb(mem.kb('Graphics') * 1024))}',
      if (mem.kb('Code') > 0) 'code ${_fmt(_mb(mem.kb('Code') * 1024))}',
      if (mem.totalPssKb != null) 'pss ${_fmt(_mb(mem.totalPssKb! * 1024))}',
    ];
    _log('$base | ${parts.join(' · ')}');
  }

  void _maybeWarnGrowth() {
    if (_warnedGrowth || _warmingUp) return;
    final List<WatchSample> recent = _recentMeasured();
    if (recent.length < 4) return;
    final int spanMs = recent.last.atMs - recent.first.atMs;
    if (spanMs < 30000) return;

    final double slope = growthMiBPerMinute(
      recent.map((WatchSample s) => s.rssMb).toList(),
      recent.map((WatchSample s) => s.atMs).toList(),
    );
    final double total = _currentRssMb - _firstRssMb;
    if (slope >= 3 && total >= 15) {
      _warnedGrowth = true;
      _log('');
      _log(
          '  !! growth ${_fmt(slope)} MB/min (${_signed(total)} MB in the last '
          '${spanMs ~/ 1000}s) — suspect leak; watching for the crash');
      _event('warning', 'rss growing ${_fmt(slope)} MB/min');
    }
  }

  List<WatchSample> _recentMeasured() {
    final int cutoff = _clock.elapsedMilliseconds - 120000;
    return _measured.where((WatchSample s) => s.atMs >= cutoff).toList();
  }

  double get _firstRssMb =>
      _measured.isNotEmpty ? _measured.first.rssMb : _samples.first.rssMb;
  double get _currentRssMb => _samples.last.rssMb;

  Future<WatchSummary> _finish() async {
    _clock.stop();
    for (final StreamSubscription<dynamic> sub in _logSubs) {
      await sub.cancel();
    }
    _logSubs.clear();

    final List<WatchSample> measured = _measured;
    final double? start = measured.isEmpty ? null : measured.first.rssMb;
    final double? end = measured.isEmpty ? null : measured.last.rssMb;
    final double? peak = measured.isEmpty
        ? null
        : measured
            .map((WatchSample s) => s.rssMb)
            .reduce((double a, double b) => a > b ? a : b);
    final int windowMs =
        measured.length < 2 ? 0 : measured.last.atMs - measured.first.atMs;

    final WatchSummary summary = WatchSummary(
      options: options,
      reportPath: _reportPath,
      duration: _clock.elapsed,
      windowMs: windowMs,
      samples: _samples.length,
      events: List<WatchEvent>.unmodifiable(_events),
      pid: _pid ?? (_samples.isEmpty ? null : _samples.last.pid),
      startRssMb: start,
      endRssMb: end,
      peakRssMb: peak,
      growthMbPerMin: measured.length < 2
          ? 0
          : growthMiBPerMinute(
              measured.map((WatchSample s) => s.rssMb).toList(),
              measured.map((WatchSample s) => s.atMs).toList(),
            ),
      bucketsDeltaMb: _bucketsDelta(measured),
    );

    _write(summary.toJson());
    await _sink?.flush();
    await _sink?.close();
    _sink = null;
    _printSummary(summary);
    return summary;
  }

  Map<String, double> _bucketsDelta(List<WatchSample> measured) {
    final List<WatchSample> detailed =
        measured.where((WatchSample s) => s.meminfo != null).toList();
    if (detailed.length < 2) return const <String, double>{};
    final Map<String, int> first = detailed.first.meminfo!.buckets;
    final Map<String, int> last = detailed.last.meminfo!.buckets;
    final Map<String, double> delta = <String, double>{};
    for (final String key in last.keys) {
      final int before = first[key] ?? 0;
      delta[key] = _mb((last[key]! - before) * 1024);
    }
    return delta;
  }

  void _printSummary(WatchSummary s) {
    _log('');
    _log('─' * 54);
    _log(
        '  ${s.options.package} · ${_duration(s.duration)} · ${s.samples} samples');
    if (s.startRssMb == null) {
      _log('  no samples after the ${s.options.warmup.inSeconds}s warm-up — '
          'run longer to get a verdict');
      _log('  report ${s.reportPath}');
      _log('─' * 54);
      return;
    }
    _log('  rss  ${_fmt(s.startRssMb!)} → ${_fmt(s.endRssMb!)} MB   '
        'peak ${_fmt(s.peakRssMb!)} MB   '
        '(warm-up ${s.options.warmup.inSeconds}s dropped)');
    _log('  trend ${_signed(s.growthMbPerMin ?? 0)} MB/min over '
        '${_duration(Duration(milliseconds: s.windowMs))}   '
        'total ${_signed((s.endRssMb ?? 0) - (s.startRssMb ?? 0))} MB');
    if (s.bucketsDeltaMb.isNotEmpty) {
      final List<MapEntry<String, double>> top = s.bucketsDeltaMb.entries
          .toList()
        ..sort((MapEntry<String, double> a, MapEntry<String, double> b) =>
            b.value.abs().compareTo(a.value.abs()));
      _log('  grew: ${top.take(3).map(
            (MapEntry<String, double> e) => '${e.key} ${_signed(e.value)}',
          ).join(' · ')}');
    }
    final int crashes = s.count('crash') + s.count('native-crash');
    if (crashes + s.count('anr') + s.count('lmk') > 0) {
      _log(
          '  crashes $crashes · anr ${s.count('anr')} · lmk ${s.count('lmk')}');
    }
    _log('  verdict ${s.verdict}');
    _log('  report ${s.reportPath}');
    _log('─' * 54);
  }

  // ---------------------------------------------------------------------------
  // ADB plumbing
  // ---------------------------------------------------------------------------

  String get _reportPath => options.out ?? _defaultReportPath();

  String _defaultReportPath() {
    final String stamp = DateTime.now()
        .toIso8601String()
        .replaceAll(':', '-')
        .replaceAll('.', '-');
    return '${Directory.current.path}/.pulseflow-watch/'
        '${options.package}-$stamp.jsonl';
  }

  Future<IOSink> _openReport() async {
    final File file = File(_reportPath);
    await file.parent.create(recursive: true);
    return file.openWrite(mode: FileMode.append);
  }

  void _write(Map<String, Object?> json) {
    _sink?.writeln(jsonEncode(json));
  }

  void _log(String line) => stdout.writeln(line);

  WatchEvent _event(
    String kind,
    String message, {
    List<String> context = const <String>[],
  }) {
    final WatchEvent event = WatchEvent(
      atMs: _clock.elapsedMilliseconds,
      kind: kind,
      message: message,
      context: context,
    );
    _events.add(event);
    _write(<String, Object?>{
      'type': 'event',
      't': event.atMs,
      'kind': kind,
      'message': message,
      'rssMb': _samples.isEmpty ? null : _currentRssMb,
      if (context.isNotEmpty) 'context': context,
    });
    return event;
  }

  Future<ProcessResult?> _run(
    List<String> args, {
    Duration timeout = const Duration(seconds: 10),
  }) async {
    Process? process;
    try {
      process = await Process.start(options.adb, <String>[
        if (options.serial != null) ...<String>['-s', options.serial!],
        ...args,
      ]);
      final Future<List<int>> out = process.stdout
          .fold<List<int>>(<int>[], (List<int> a, List<int> b) => a..addAll(b));
      final Future<List<int>> err = process.stderr
          .fold<List<int>>(<int>[], (List<int> a, List<int> b) => a..addAll(b));
      final int code = await process.exitCode.timeout(timeout);
      return ProcessResult(
        process.pid,
        code,
        utf8.decode(await out, allowMalformed: true),
        utf8.decode(await err, allowMalformed: true),
      );
    } on TimeoutException {
      process?.kill(ProcessSignal.sigkill);
      return null;
    } catch (_) {
      return null;
    }
  }

  Future<int?> _pidOf() async {
    final ProcessResult? result = await _run(
        <String>['shell', 'pidof -s ${options.package}'],
        timeout: const Duration(seconds: 5));
    if (result == null) return null;
    final int? pid = int.tryParse('${result.stdout}'.trim());
    return pid;
  }

  Future<int> _pidCountOf() async {
    final ProcessResult? result = await _run(
        <String>['shell', 'pidof ${options.package}'],
        timeout: const Duration(seconds: 5));
    final String out = '${result?.stdout ?? ''}'.trim();
    if (out.isEmpty) return 0;
    return out.split(RegExp(r'\s+')).length;
  }

  Future<int> _detectPageSize() async {
    final ProcessResult? result = await _run(
        <String>['shell', 'getconf PAGESIZE'],
        timeout: const Duration(seconds: 5));
    return int.tryParse('${result?.stdout ?? ''}'.trim()) ?? kDefaultPageSize;
  }

  Future<void> _launch() async {
    final ProcessResult? result = await _run(<String>[
      'shell',
      'monkey -p ${options.package} -c android.intent.category.LAUNCHER 1',
    ]);
    if (result == null || result.exitCode != 0) {
      _event('warning', 'could not launch ${options.package}');
    }
  }

  Future<String> _crashBuffer() async {
    final ProcessResult? result = await _run(
      <String>['logcat', '-b', 'crash', '-d', '-t', '80'],
      timeout: const Duration(seconds: 8),
    );
    final String out = '${result?.stdout ?? ''}'.trim();
    if (out.isEmpty) return '';
    final List<String> recent = recentCrashLines(out);
    return recent.take(40).join('\n');
  }

  // ---------------------------------------------------------------------------
  // logcat
  // ---------------------------------------------------------------------------

  Future<void> _startLogcat() async {
    try {
      _logcat = await Process.start(options.adb, <String>[
        if (options.serial != null) ...<String>['-s', options.serial!],
        'logcat',
        '-v',
        'epoch',
        '-T',
        '1',
      ]);
    } catch (_) {
      _event('warning', 'logcat unavailable — crash detection disabled');
      return;
    }
    _pumpLogcat(_logcat!, _onLogLine);
  }

  void _pumpLogcat(Process process, void Function(String) onLine) {
    _logSubs.add(process.stdout
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .listen(onLine, onError: (Object _) {}));
    _logSubs.add(process.stderr
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .listen((String _) {}, onError: (Object _) {}));
    unawaited(process.exitCode.then((int _) {
      if (identical(_logcat, process)) _logcat = null;
    }));
  }

  static final RegExp _hotLine = RegExp(
    r'FATAL EXCEPTION|ANR in |Fatal signal|lowmemorykiller|OutOfMemoryError|has died|Force finishing activity',
  );

  String _classify(String line) {
    if (line.contains('lowmemorykiller')) return 'lmk';
    if (line.contains('ANR in ')) return 'anr';
    if (line.contains('Fatal signal') || line.contains('tombstone')) {
      return 'native-crash';
    }
    if (line.contains('OutOfMemoryError')) return 'oom';
    if (line.contains('FATAL EXCEPTION')) return 'crash';
    return 'process-died';
  }

  void _onLogLine(String line) {
    if (line.trim().isEmpty) return;
    _logRing.addLast(line);
    while (_logRing.length > 60) {
      _logRing.removeFirst();
    }

    final RegExpMatch? match = _hotLine.firstMatch(line);
    if (match == null) return;
    final String kind = _classify(line);
    final bool aboutUs = line.contains(options.package) ||
        (_pid != null && RegExp('\\b$_pid\\b').hasMatch(line));
    if (!aboutUs) return;

    final int now = _clock.elapsedMilliseconds;
    final String key = '$kind:${line.trim()}';
    if (key == _lastEventKey && now - _lastEventAtMs < 3000) return;
    _lastEventKey = key;
    _lastEventAtMs = now;

    _events.add(WatchEvent(
      atMs: now,
      kind: kind,
      message: line.trim(),
      context: List<String>.from(_logRing),
    ));
    _write(<String, Object?>{
      'type': 'event',
      't': now,
      'kind': kind,
      'message': line.trim(),
      'pid': _pid,
      'rssMb': _samples.isEmpty ? null : _currentRssMb,
      'context': _logRing.toList(),
    });

    _log('');
    _log('  !! ${kind.toUpperCase()} after $elapsedLabel'
        '${_samples.isEmpty ? '' : ' · rss ${_fmt(_currentRssMb)} MB'}');
    _log('  | ${line.trim()}');
  }

  // ---------------------------------------------------------------------------
  // formatting
  // ---------------------------------------------------------------------------

  String _duration(Duration d) =>
      '${d.inMinutes}m${(d.inSeconds % 60).toString().padLeft(2, '0')}s';

  String _fmt(double v) => v.toStringAsFixed(1);

  String _signed(double v) => v >= 0 ? '+${_fmt(v)}' : _fmt(v);
}

double _mb(int bytes) => bytes / (1024 * 1024);

int? _firstInt(String line) {
  final RegExpMatch? match = RegExp(r'(\d+)').firstMatch(line);
  return match == null ? null : int.tryParse(match.group(1)!);
}

int? _intAfter(String line, String needle) {
  final int at = line.indexOf(needle);
  if (at < 0) return null;
  final RegExpMatch? match =
      RegExp(r'(\d+)').firstMatch(line.substring(at + needle.length));
  return match == null ? null : int.tryParse(match.group(1)!);
}
