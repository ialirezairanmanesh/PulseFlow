# PulseFlow — فایل‌های پروژه

کد کامل اپ اینجاست:

- پوشه: `docs/pulseflow/`
- زیپ یک‌جا: `docs/pulseflow.zip`

## روی لوکال

1. پوشه `docs/pulseflow` را کپی کن، یا `docs/pulseflow.zip` را از زیپ دربیار
2. داخل پوشه (Node 18+):

```bash
npm install
npm run dev
```

3. باز کن: http://127.0.0.1:3846

## بعد از Connect

صفحهٔ اصلی **Problems** است (مسائل رتبه‌بندی‌شده). نمودارها و استرس در صفحات جدا:

`/problems` · `/widgets` · `/frames` · `/memory` · `/network` · `/tools`

## ویجت‌های پرمصرف

برای دیدن لیست ویجت‌هایی که زیاد rebuild می‌شوند:

1. فایل `docs/pulseflow/examples/pulseflow_extension.dart` را به پروژه Flutter کپی کن
2. در `main()` قبل از `runApp` صدا بزن: `registerPulseFlowExtensions();`
3. Hot-restart کن و در PulseFlow دوباره Connect بزن

بدون این فایل هم نمودار Build/Raster و حافظه کار می‌کند؛ فقط Problems/Widgets توضیح می‌دهد که probe نیست.

## نگهبان بدون سربار (watch)

وقتی اپ «کم‌کم سنگین می‌شود و یک‌هو می‌ترکد» و نمی‌خواهی خود ابزار روی اپ اثر بگذارد، از این
استفاده کن. همه‌چیز از بیرون و روی هاست با ADB انجام می‌شود: نه VM Service، نه probe داخل اپ،
نه evaluate. در بیلد release هم کار می‌کند.

```bash
./watch.sh                       # همان اپی که روی صفحه باز است
./watch.sh com.example.myapp            # اتصال به یک پکیج
./watch.sh com.example.myapp --launch   # اجرا از کولد استارت
./watch.sh --list                # پکیج‌های نصب‌شده
```

یا از داخل داشبورد: صفحهٔ **Watch** (http://127.0.0.1:3846/watch) — پکیج را انتخاب کن،
Start بزن و خروجی زنده و خلاصهٔ نهایی را همان‌جا ببین. مسیر CLI معادل هم `make watch` است.

از داخل چت هم (MCP): ابزارهای `pulseflow_watch_start` (بدون پکیج = اپ فورگراند)،
`pulseflow_watch_status` (با `waitMs` برای انتظار، و `cursor` برای ادامه)،
`pulseflow_watch_stop` (خلاصهٔ نهایی) و `pulseflow_watch_apps` (لیست پکیج‌ها).
MCP و داشبورد هرکدام نگهبان مستقل خودشان را اجرا می‌کنند؛ همزمان هر دو را روشن نکن.

هر ۲ ثانیه RSS/نخ‌ها و هر ۳۰ ثانیه breakdown (Java/Native/Graphics/Code) خوانده می‌شود؛
crash/ANR/LMK از logcat ثبت می‌شود و یک فایل JSONL در `.pulseflow-watch/` می‌ماند.
خروجی نهایی: روند MB/min، پرش‌داشته‌ها و verdict (`growing`/`flat`/`crash`/`inconclusive`).

