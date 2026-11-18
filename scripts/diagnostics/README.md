# Diagnostics & Reverse-Engineering Scripts

This directory contains standalone diagnostic, benchmarking, and reverse-engineering scripts used during development to probe streaming providers, test headless anti-bot bypasses, and inspect payload formats.

> [!NOTE]
> These scripts are intended for developers and contributors investigating upstream stream sources or debugging provider extractors. They are not required for regular Strix runtime operations.

## Scripts Overview

* **`diag_cinejoy.ts`**: Headless resolver probe for Cinejoy streams, verifying CDN headers (`Origin: https://cinejoy.pk`) and resolve latency.
* **`diag_wyzie.ts`**: Subtitle API verification and probe script for Wyzie subtitle endpoints.
* **`diag_subtitles.ts`**: Diagnostic utility for testing multilingual subtitle discovery and format conversion.
* **`diag_network.ts`**: Network packet and request interception probe for reverse engineering target video embeds.
* **`diag_headless_speed.ts`**: Benchmark comparing browser startup and page settlement latencies across headless vs headed modes.
* **`diag_server_formats.ts`**: Inspects upstream CDN response headers, mime types, and compression encodings.
* **`diag_dom_census.ts`**: Scans the DOM and shadow roots of video players to identify autoplay buttons and iframe hierarchies.

## Running a Script

To run any diagnostic script:

```bash
bun scripts/diagnostics/<script_name>.ts [args...]
```
