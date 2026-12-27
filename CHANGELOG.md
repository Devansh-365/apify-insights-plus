# Changelog

All notable changes are listed here, newest first. Versions follow [semantic versioning](https://semver.org): a major version for changes that need new permissions or change how data is handled, a minor version for new features, a patch version for fixes.

## [1.1.3] - 2026-12-27

No new permissions, and no change to what data is read, stored or sent.

### Changed

- **Exact totals on the Monetization chart.** The Costs, Revenue and Profit boxes show the full amount to the cent instead of rounding to thousands, matching the portfolio table and the tooltips.

## [1.1.2] - 2026-12-27

No new permissions, and no change to what data is read, stored or sent.

### Changed

- **Newest Actor picks load sooner.** Creation dates start loading in the background when the Monetization page opens, instead of when the picker opens. Dates the portfolio already downloads are reused, so only the remaining Actors are fetched. Opening the picker moves every remaining request ahead of the charts, and the picker shows how many dates are left ("Loading dates… 34 of 120").

## [1.1.1] - 2026-12-27

No new permissions, and no change to what data is read, stored or sent.

### Added

- **Newest 5, 10 or 15 Actors** in the Actor picker on the Plus Monetization view. One click scopes every chart, the portfolio table and the JSON export to the Actors you created most recently, and the button reads "Newest 5". Creation dates come from each Actor's public record and are saved per account, so later visits only look up new Actors.

## [1.1.0] - 2026-12-13

No new permissions, and no change to what data is read, stored or sent.

### Added

- **Actor filter on the Plus Monetization view.** A searchable picker scopes every chart, the portfolio table and the JSON export to the Actors you choose. An Actor picked in Apify's own picker carries over to Plus.
- **Store status filter on My Actors.** It replaces the "Not public" toggle and lists Actors that are under maintenance or deprecated, with a count for each.
- **Actor freshness.** The portfolio has an Updated column, an "Updated this week" tile, an Updated filter and an "Update overdue" action for earning Actors with no build in over 30 days. The profile panel has an "Updated this week" row.
- **Pricing history in the portfolio.** Actors with price changes show "N price changes" under their name. It opens a list of changes, newest first, and compares revenue per day before and after the latest price rise, cut or model switch.
- **Build regression check.** The portfolio flags an Actor whose failure rate rose after its latest build.
- **Catalogue stats in the profile panel**, for any builder's apify.com profile.
- **Weekly rank move on Builder Benchmark tags**, such as ▲12, counting only builders ranked in both weekly snapshots.

### Fixed

- Profile sorts by newest and recently updated, and the Last run chip, read each Actor's own record again, because the Store list no longer carries those dates.

## [1.0.0] - 2026-11-09

The first Chrome Web Store release.

### Changed

- Renamed from "Apify Insights Plus" to **Insights Plus for Apify**, to make clear it is an independent tool. The popup footer and README now say it is not affiliated with Apify.
- Pages on apify.com load 14 scripts instead of 31. Console-only code (Monetization, Portfolio, Acquisition, Quality, Today, Debugging, Not public filter) loads only on console.apify.com.
- Requires Chrome 111 or newer.

### Added

- When Plus code fails on a page, for example because Apify changed the Console, a notice offers Apify's original view. Apify's page keeps working.
- After the extension updates under an open tab, its timers stop and a notice asks you to reload the page, instead of errors piling up in the console.
- **Settings → Diagnostics** in the popup saves a report for bug reports: version, recent extension errors with query strings removed, and load timings. It is saved on your computer and contains no Apify data or token.
- The popup footer shows the version and links to the privacy policy. If the privacy policy changes in a future version, the popup says so.

### Security

- The page script refuses analytics responses larger than 5 MB.
- The extension ignores bridge events that don't have the expected shape.

### Documentation

- New [privacy policy](PRIVACY.md), [security policy](SECURITY.md) and [contributing guide](CONTRIBUTING.md).
- README rewritten with the current maintainer and the original project's credit.

## 0.0.1 - development versions

Never published to the Chrome Web Store. Installed from source between September and November 2026, starting from a fork of [igolaizola/apify-insights-plus](https://github.com/igolaizola/apify-insights-plus): ranged Monetization charts, Acquisition and Quality tables, the run success overview, public Actor and profile stats, Actor portfolio, Acquisition triage, Today list, the builder benchmark, range JSON export, profile quick views and feature switches.
