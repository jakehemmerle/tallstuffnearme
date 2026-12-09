Inter 4.1 by Rasmus Andersson, distributed under the SIL Open Font License.

Source: https://github.com/rsms/inter/releases/tag/v4.1

`LICENSE.txt` and the source `InterVariable.woff2` come from `Inter-4.1.zip`.
The font is tracked locally so Next builds do not contact Google Fonts.

`InterVariable-latin.woff2` is that font cut to the weights the app uses
(400–700, optical size pinned to its 14 default), Basic Latin, Latin-1 and general punctuation, and
the OpenType features browsers apply by default; other characters fall back to
the system font. FAA records are ASCII. Regenerate with fontTools
(`python3.withPackages (p: [p.fonttools p.brotli])`):

```sh
python3 -c 'from fontTools.ttLib import TTFont; t = TTFont("InterVariable.woff2"); t.flavor = None; t.save("inter.ttf")'
python3 -m fontTools.varLib.instancer inter.ttf wght=400:700 opsz=drop -o inst.ttf
python3 -m fontTools.subset inst.ttf --flavor=woff2 --output-file=InterVariable-latin.woff2 \
  --unicodes=U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+2074,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD \
  --layout-features=ccmp,locl,mark,mkmk,kern,liga,clig,calt,rlig,rclt,rvrn
```
