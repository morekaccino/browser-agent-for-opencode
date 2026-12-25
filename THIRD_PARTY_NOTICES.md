# Third-party notices

Browser Agent for opencode bundles the following runtime components. Their
licenses apply to those components, not to this project's original code.

## Runtime dependencies

| Component | License | Project |
| --- | --- | --- |
| React | MIT | https://github.com/facebook/react |
| React DOM | MIT | https://github.com/facebook/react |
| `@opencode/client` | MIT | https://github.com/anomalyco/opencode |
| opencode UI icons, design tokens, and OpenMono font | MIT (code) / SIL OFL 1.1 (font) | https://github.com/anomalyco/opencode |
| `croner` | MIT | https://github.com/hexagon/croner |
| `marked` | MIT | https://github.com/markedjs/marked |
| `dompurify` | MPL-2.0 OR Apache-2.0 (used here under Apache-2.0) | https://github.com/cure53/DOMPurify |

## Fonts

| Font | License | Project |
| --- | --- | --- |
| Inter | SIL Open Font License 1.1 | https://github.com/rsms/inter |
| OpenMono | SIL Open Font License 1.1 | https://github.com/anomalyco/opencode |

Inter is distributed through `@fontsource-variable/inter`. OpenMono woff2 subsets
are copied from opencode's desktop web assets; the copyright and license text is
included at `extension/public/fonts/OpenMono-OFL.txt`. The SIL Open Font License
1.1 is available at https://openfontlicense.org/.

## Build-only tools

WXT, Vite, TypeScript, and the WXT React module are used to build the
extension and are not shipped as separate runtime packages:

- WXT — MIT — https://github.com/wxt-dev/wxt
- Vite — MIT — https://github.com/vitejs/vite
- TypeScript — Apache-2.0 — https://github.com/microsoft/TypeScript

Full license texts for installed packages are available in each package's
directory under `extension/node_modules/`.

## opencode

This is an independent project. It is not affiliated with, endorsed by, or
sponsored by Anomaly Innovations, Inc., the opencode project, or Google.
opencode and Chrome are trademarks of their respective owners.
