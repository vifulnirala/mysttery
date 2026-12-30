# Mystery Vault — Native Windows (C# WinUI 3 + WebView2)

Native Windows 11 desktop migration of Mystery Vault. The existing Electron/Node desktop app in the repository root remains untouched and fully functional while the native WinUI 3 port is built alongside it under `native/`.

## Projects
- **`MysteryVault.Core`** (`net8.0`): Cross-platform business logic — TMDB v3 client (with released-only season/episode filtering), all 5 embed servers + Vidcore → `vidnest.pro` unwrapper, hybrid recommendation engine (secret last-50 watch history with exponential recency decay), atomic JSON storage (`%APPDATA%\mystery-vault`), and multi-layer ad-block + AdGuard DoH verifier.
- **`MysteryVault.Tests`** (`net8.0`): xUnit test suite verifying embed URL resolution, Vidcore unwrapping, recommendation scoring, released-only season/episode filtering, atomic storage, and ad-block rules.
- **`MysteryVault.WinUI`** (`net8.0-windows10.0.19041.0`): WinUI 3 Fluent Design desktop shell (Mica backdrop, virtualized horizontal shelves, Movie/TV search filter, Prime Video-style Details page with top-left Back button, Settings with Verify DNS, and a lazy-instantiated `WebView2` player hard-disposed on close).

## Build & Test
```powershell
# Run core unit tests (Windows or Linux)
dotnet test native/MysteryVault.Tests/MysteryVault.Tests.csproj

# Publish self-contained WinUI 3 app (Windows x64)
dotnet publish native/MysteryVault.WinUI/MysteryVault.WinUI.csproj -c Release -r win-x64 -p:Platform=x64 -o native/publish/win-x64
```
