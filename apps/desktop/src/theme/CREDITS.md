# Theme Credits & Licenses

The 9 live WebGL (GLSL ES 1.00) scene themes, glass shell math, drivers, and bundled Jost font are ported from **BB Studio** (`plugins/packages/bb-studio/src/theme/`).

## Scene Themes

| Theme                                                                                                   | Source                                                                                    | License / Attribution                                               |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Miami 1985, Event Horizon, Grid, Kyoto Garden, Forest, Aurora Fjord, Tonight's Sky, Data City, Deep Sea | BB Studio (original GLSL ES 1.00 shaders & procedural canvas drivers)                     | MIT (BB Studio)                                                     |
| Forest & Kyoto Garden weather                                                                           | [Open-Meteo](https://open-meteo.com/) Forecast & Geocoding APIs                           | Data CC BY 4.0 — Weather data by Open-Meteo.com                     |
| Time-zone coarse fallback place                                                                         | tz database (`zone1970.tab` / `zone.tab`)                                                 | Public domain                                                       |
| Tonight's Sky ephemeris                                                                                 | [Astronomy Engine](https://github.com/cosinekitty/astronomy) `2.1.19`                     | MIT — Copyright (c) 2019-2023 Don Cross                             |
| Tonight's Sky star catalog (2,887 stars to mag 5.5)                                                     | Yale Bright Star Catalogue, 5th Revised Ed. (BSC5, ADC/CDS V/50)                          | Public domain — Hoffleit & Warren, Yale University Observatory      |
| Tonight's Sky constellation lines (89 figures)                                                          | [d3-celestial](https://github.com/ofrohn/d3-celestial) (`commit 7e720a3`)                 | BSD-3-Clause — Copyright (c) 2015, Olaf Frohn. All rights reserved. |
| Tonight's Sky meteor showers                                                                            | [International Meteor Organization](https://www.imo.net/resources/calendar/) working list | Facts entered by hand                                               |

## Bundled Fonts

| Font                                  | File                                            | Source                                                                  | License                                                             |
| ------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Jost (variable 100–900, Latin subset) | `fonts/Jost-latin.woff2` (`fonts/Jost-OFL.txt`) | [indestructible-type/Jost](https://github.com/indestructible-type/Jost) | SIL Open Font License 1.1 — Copyright 2020 The Jost Project Authors |

## BSD-3-Clause Notice (d3-celestial constellation data)

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
