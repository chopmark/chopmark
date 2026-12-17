// The review app's one stylesheet and its two typefaces (design section 24.2).
//
// Every page carries this stylesheet in its one style element; the policy pins it by
// its hash. The sizes, weights, line heights, spacing, radii and colours are the design
// system of section 24.2 and nothing else: a unit test reads the stylesheet and fails on
// any value outside the allowed sets, and another computes the contrast of every text
// and control-border colour against the ground it sits on.
//
// The typefaces are embedded in the binary and served from this same origin under a
// fixed path with a hash of their content in the name, without a session (they are not
// secret). Both are under the SIL Open Font License 1.1; the texts are in assets/fonts/.

use std::sync::OnceLock;

/// A typeface file: the name it is served under (with the first 12 hex digits of its
/// SHA-256), and its bytes.
pub struct Font {
    pub path: &'static str,
    pub bytes: &'static [u8],
}

/// Hanken Grotesk (variable weight, Latin) and Commit Mono 400 and 600 (Latin).
pub const FONTS: [Font; 3] = [
    Font { path: "/fonts/hanken-grotesk-latin-wght-e9201eddf1d4.woff2", bytes: include_bytes!("../assets/fonts/hanken-grotesk-latin-wght-normal.woff2") },
    Font { path: "/fonts/commit-mono-latin-400-86132abb57fc.woff2", bytes: include_bytes!("../assets/fonts/commit-mono-latin-400-normal.woff2") },
    Font { path: "/fonts/commit-mono-latin-600-48b706451277.woff2", bytes: include_bytes!("../assets/fonts/commit-mono-latin-600-normal.woff2") },
];

/// The typeface served at this path, if any.
pub fn font(path: &str) -> Option<&'static Font> {
    FONTS.iter().find(|f| f.path == path)
}

pub const CSS: &str = r#"
@font-face{font-family:"Hanken Grotesk";font-style:normal;font-weight:100 900;font-display:swap;src:url("/fonts/hanken-grotesk-latin-wght-e9201eddf1d4.woff2") format("woff2")}
@font-face{font-family:"Commit Mono";font-style:normal;font-weight:400;font-display:swap;src:url("/fonts/commit-mono-latin-400-86132abb57fc.woff2") format("woff2")}
@font-face{font-family:"Commit Mono";font-style:normal;font-weight:600;font-display:swap;src:url("/fonts/commit-mono-latin-600-48b706451277.woff2") format("woff2")}
:root{
 color-scheme:dark;
 --desk:#09090b;--raised:#111114;--fill:#1d1d22;
 --text:#fafafa;--text-2:#a1a1aa;--text-3:#86868f;
 --row:rgb(255 255 255 / .08);--rule:rgb(255 255 255 / .14);--top:rgb(255 255 255 / .18);--edge:rgb(255 255 255 / .40);
 --green:#34d399;--grey-fill:#52525b;
 --hover:rgb(255 255 255 / .04);
 --plum:59 16 53;--mauve:138 63 110;--rose:201 123 142;
 --sans:"Hanken Grotesk",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
 --mono:"Commit Mono",ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
 --t12:12px;--t13:13px;--t14:14px;--t16:16px;--t20:20px;--t24:24px;
 --l16:16px;--l20:20px;--l24:24px;--l28:28px;--l32:32px;
 --s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;--s7:48px;
 --gut:24px;--sheet-x:40px;--label:208px;--measure:64ch;--wrap:1168px;
 --r1:3px;--r2:6px;--r3:8px;
}
*,*::before,*::after{box-sizing:border-box}
html{background:var(--desk);-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--desk);color:var(--text);font:400 var(--t14)/var(--l20) var(--sans);font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
h1,h2,h3,p,dl,dd,pre,figure{margin:0}
ol,ul{margin:0;padding:0;list-style:none}
table{border-collapse:collapse;border-spacing:0}
th{font-weight:inherit;text-align:left}
a{color:inherit;text-decoration-line:underline;text-decoration-thickness:1px;text-underline-offset:3px;text-decoration-color:var(--text-3)}
a:hover{text-decoration-color:currentColor}
:focus-visible{outline:2px solid var(--text);outline-offset:2px}
[tabindex="-1"]:focus:not(:focus-visible){outline:none}
:target{outline:2px solid var(--text);outline-offset:2px}
#main:target{outline:none}
h2:target{outline:none}
[id]{scroll-margin-top:var(--s5)}
code,.mono{font-family:var(--mono);font-size:var(--t14);line-height:var(--l20);font-weight:400}
code,.v,.name{white-space:pre-wrap;overflow-wrap:anywhere}
.name,[data-undo]{white-space:pre-wrap;overflow-wrap:anywhere}
.name{font-family:var(--mono)}
.sentence .name,.scope .name,.l1 .name,.showing .name,.look .where .name{white-space:pre}
.type{font:400 var(--t12)/var(--l16) var(--mono);color:var(--text-3)}
.meta{font-size:var(--t13);line-height:var(--l20);color:var(--text-3)}
.vh,.side{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.dot,.go{color:var(--text-3)}
.skip{position:absolute;left:var(--s4);top:var(--s2);z-index:20;padding:var(--s2) var(--s3);border-radius:var(--r2);background:var(--text);color:var(--desk);text-decoration:none;font-weight:500;transform:translateY(-200%)}
.skip:focus{transform:none}
.bar{height:48px;border-bottom:1px solid var(--rule)}
.bar-in{max-width:var(--wrap);height:100%;margin:0 auto;padding:0 var(--gut);display:flex;align-items:center;gap:var(--s5)}
.brand{display:inline-flex;align-items:center;gap:var(--s2);font-weight:500;text-decoration:none;flex:none}
.mark{width:16px;height:16px;fill:currentColor;flex:none}
.dbl{color:var(--text-2);min-width:0;overflow-wrap:anywhere}
.dbl code{color:var(--text-2);white-space:pre-wrap}
.nav{display:flex;align-self:stretch;gap:var(--s5);flex:none}
.nav a{display:inline-flex;align-items:center;gap:var(--s2);border-bottom:2px solid transparent;color:var(--text-2);text-decoration:none}
.nav a:hover,.nav a[aria-current]{color:var(--text)}
.nav a[aria-current]{border-bottom-color:var(--text)}
.lock{margin:0 0 0 auto}
.page{max-width:var(--wrap);margin:0 auto;padding:var(--s6) var(--gut) var(--s7)}
.head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--s2) var(--s5);margin-bottom:var(--s6)}
.hg{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s3)}
.h1{font:500 var(--t20)/var(--l28) var(--sans);letter-spacing:-.01em}
.sub{margin-top:var(--s1);color:var(--text-2)}
.dsec+.dsec{margin-top:var(--s6)}
.dh{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s3);padding-bottom:var(--s3);border-bottom:1px solid var(--rule)}
.dh h2{font:500 var(--t16)/var(--l24) var(--sans)}
.line{margin-top:var(--s3);max-width:var(--measure);color:var(--text-2)}
.badge{display:inline-flex;align-items:center;gap:var(--s1);height:20px;padding:0 var(--s2);border:1px solid var(--text-2);border-radius:var(--r1);font:500 var(--t12)/var(--l16) var(--sans);color:var(--text);white-space:nowrap;flex:none}
.badge .g{width:12px;text-align:center;flex:none}
.ht .badge{min-width:104px}
.badge-pending{border-color:var(--edge);color:var(--text-2)}
.badge-approved{border-style:dotted}
.badge-stale{border-style:dashed}
.badge-rejected{background:var(--grey-fill);border-color:var(--grey-fill)}
.badge-unknown{background:var(--text);border-color:var(--text);color:var(--desk)}
.badge-not-applied{background:repeating-linear-gradient(135deg,rgb(255 255 255 / .18) 0 1px,transparent 1px 5px)}
.badge-applied{color:var(--green);border-color:var(--green)}
.stamp{display:inline-block;padding:var(--s2) var(--s3);border:2px solid var(--green);border-radius:0;color:var(--green)}
.stamp .st1{display:block;font:500 var(--t16)/var(--l24) var(--sans)}
.stamp .st2{display:block;font:400 var(--t14)/var(--l20) var(--mono)}
.tok{display:inline-block;padding:0 var(--s1);border:1px dashed currentColor;border-radius:var(--r1);font:400 var(--t12)/var(--l16) var(--mono);color:var(--text-2);white-space:nowrap;vertical-align:1px}
.tok[data-u]::after{content:attr(data-u)}
.tokg{display:inline-block;padding:0 var(--s1);border:1px dashed currentColor;border-radius:var(--r1);font-weight:600;line-height:var(--l16);color:var(--text);white-space:nowrap}
code.null::before,code.empty::before{display:inline-block;padding:0 var(--s1);border:1px dashed currentColor;border-radius:var(--r1);font:400 var(--t12)/var(--l16) var(--mono);white-space:nowrap;vertical-align:1px}
code.null::before{content:"null"}
code.empty::before{content:"empty text"}
.ell{color:var(--text-3)}
.nw{white-space:nowrap}
.digest{display:inline-block;max-width:32ch;overflow-wrap:anywhere}
.len{margin-left:var(--s2);font-size:var(--t13);color:var(--text-3);white-space:nowrap}
.more{margin-top:var(--s1)}
.more .disc-body{margin-top:var(--s2)}
:has(> details.more[open]) > code.cut{display:none}
details.more .c,details.more[open] .o{display:none}
details.more[open] .c{display:inline}
.fw{display:inline-flex;align-items:center;height:20px;padding:0 var(--s1);border:1px solid var(--text);border-radius:var(--r1);font:500 var(--t12)/var(--l16) var(--sans);color:var(--text);white-space:nowrap;vertical-align:1px}
.btn{display:inline-flex;align-items:center;justify-content:center;height:40px;padding:0 var(--s4);border:1px solid var(--edge);border-radius:var(--r2);background:transparent;color:var(--text);font:500 var(--t14)/var(--l20) var(--sans);text-decoration:none;white-space:nowrap;cursor:pointer}
.btn.sm{height:32px;padding:0 var(--s3)}
.btn:hover{background:var(--hover)}
.btn.primary{background:var(--text);border-color:var(--text);color:var(--desk)}
.btn.primary:hover{background:var(--text)}
span.btn{color:var(--text-3);border-color:var(--row);cursor:default}
span.btn:hover{background:none}
.field{display:block;width:100%;height:40px;padding:0 var(--s3);border:1px solid var(--edge);border-radius:var(--r2);background:var(--raised);color:var(--text);font:400 var(--t14)/var(--l20) var(--sans)}
.field[aria-invalid="true"]{border-color:var(--text)}
.lab{display:block;margin-bottom:var(--s2);font:500 var(--t12)/var(--l16) var(--sans);color:var(--text-3)}
.lab .opt{font-weight:400}
details>summary{list-style:none;cursor:pointer}
details>summary::-webkit-details-marker{display:none}
.disc{display:inline-flex;align-items:center;gap:var(--s2);font:500 var(--t13)/var(--l20) var(--sans)}
summary.disc{min-height:24px}
.disc code{font-size:var(--t13)}
.dbox{position:relative;display:inline-block;width:14px;height:14px;flex:none;border:1px solid currentColor;border-radius:var(--r1)}
.dbox::before,.dbox::after{content:"";position:absolute;inset:0;margin:auto;background:currentColor}
.dbox::before{width:8px;height:1px}
.dbox::after{width:1px;height:8px}
details[open]>summary .dbox::after{display:none}
.disc-body{margin-top:var(--s3)}
.tabs{display:flex;gap:var(--s5);border-bottom:1px solid var(--top)}
.tabs a{display:inline-flex;align-items:center;height:40px;border-bottom:2px solid transparent;font-weight:500;color:var(--text-2);text-decoration:none}
.tabs a:hover{color:var(--text)}
.tabs a[aria-current]{color:var(--text);border-bottom-color:var(--text)}
.tabs.choose a{color:var(--text)}
.tabs.choose a:hover{border-bottom-color:var(--edge)}
.unlock{position:relative;min-height:calc(100vh - 49px);display:grid;grid-template-rows:calc(32vh - 48px) auto 1fr;overflow:hidden}
.unlock-in{grid-row:2;position:relative;z-index:1;width:100%;max-width:var(--wrap);margin:0 auto;padding:0 var(--gut) var(--s7)}
.unlock-col{width:100%;max-width:340px}
.unlock-col .lede{margin-top:var(--s2);color:var(--text-2)}
.unlock-col form{margin-top:var(--s5)}
.unlock-col .btn{width:100%;margin-top:var(--s3)}
.unlock-col .help{margin-top:var(--s4)}
.unlock-col .help+.help{margin-top:var(--s2)}
.err{margin-bottom:var(--s3);font-weight:500}
.glow{position:absolute;left:0;right:0;bottom:0;height:60%;pointer-events:none;background:radial-gradient(ellipse 640px 360px at calc(max(0px, (100vw - 1168px) / 2) + 24px + 170px) 112% in oklab,rgb(var(--rose) / .40) 0%,rgb(var(--mauve) / .24) 30%,rgb(var(--plum) / .14) 60%,rgb(var(--plum) / 0) 100%)}
.help{font-size:var(--t13);line-height:var(--l20);color:var(--text-3)}
.err,.lede,.help,.d-sent,.band p{text-wrap:pretty}
.ilist.only{border-top:1px solid var(--rule)}
.ilist>li{border-bottom:1px solid var(--row)}
.irow{display:grid;grid-template-columns:104px minmax(0,1fr) auto;column-gap:var(--s4);row-gap:var(--s1);align-items:start;margin:0 -12px;padding:var(--s3);text-decoration:none}
.irow:hover{background:var(--hover)}
.irow .badge{grid-column:1;grid-row:1}
.l1{grid-column:2;display:flex;flex-wrap:wrap;align-items:baseline;column-gap:var(--s2)}
.l1 .name{color:var(--text-2)}
.act{font-weight:500}
.l1 .flags{color:var(--text-2)}
.l1 .flags b{font-weight:500;color:var(--text)}
.l2{grid-column:2;max-width:var(--measure);color:var(--text-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.irow .when{grid-column:3;grid-row:1;white-space:nowrap}
.irow .when .go{margin-left:var(--s2)}
.irow.wait{grid-template-columns:minmax(0,1fr) auto}
.irow.wait .l1,.irow.wait .l2{grid-column:1}
.irow.wait .when{grid-column:2}
.empty{padding-top:var(--s7);max-width:var(--measure)}
.empty .lede{margin-top:var(--s2);color:var(--text-2)}
.empty .meta{margin-top:var(--s2)}
.empty .links{display:flex;flex-wrap:wrap;gap:var(--s2) var(--s5);margin-top:var(--s5)}
.crumb{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:var(--s2) var(--s4);margin-bottom:var(--s4);color:var(--text-2)}
.crumb code{color:var(--text-2)}
.crumb .here{color:var(--text-3)}
.crumb .off{color:var(--text-3)}
.crumb a{padding-block:4px}
.sheet{background:var(--raised);color:var(--text);border-radius:var(--r3);padding:var(--s6) var(--sheet-x) var(--sheet-x)}
.lg{display:grid;grid-template-columns:var(--label) minmax(0,1fr);column-gap:var(--s4);row-gap:var(--s2);align-items:baseline}
.lg>dt{font:500 var(--t12)/var(--l16) var(--sans);color:var(--text-3)}
.lg>dd{min-width:0;overflow-wrap:anywhere}
.s-top{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:var(--s4);align-items:baseline}
.s-top .to{font-weight:500}
.to-m{display:none}
.sentence{max-width:var(--measure);font:500 var(--t24)/var(--l32) var(--sans);letter-spacing:-.01em}
.sentence .name{font-size:.9em;font-weight:400;letter-spacing:0}
.undo-of{margin-top:var(--s2);color:var(--text-2)}
.status{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);margin-top:var(--s3)}
.status+.err{margin-top:var(--s3)}
.band{margin:var(--s4) -40px 0;padding:var(--s4) var(--sheet-x);background:var(--fill)}
.band p{max-width:var(--measure)}
.band p+p,.band p+.mono-block,.band .mono-block+p,.band .copyline+p{margin-top:var(--s2)}
.band .lead{font-weight:500}
.band .quote{padding-left:var(--s3);border-left:2px solid var(--edge)}
.mono-block{max-width:var(--measure);padding:var(--s3) var(--s4);border-radius:var(--r2);background:var(--raised);font:400 var(--t14)/var(--l20) var(--mono);white-space:pre-wrap;overflow-wrap:anywhere}
.reason{margin-top:var(--s5)}
.reason dd{font:400 var(--t16)/var(--l24) var(--sans);max-width:var(--measure)}
.flagline{display:block;margin-top:var(--s2);font-size:var(--t13);line-height:var(--l20);color:var(--text-2)}
.flagline .fw{margin-right:var(--s2)}
.flagline .note{display:inline}
.ssec{margin-top:var(--s7)}
.sh{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s3)}
.sh h2{position:relative;font:500 var(--t16)/var(--l24) var(--sans)}
.sn{position:absolute;right:calc(100% + 16px);top:4px;font:400 var(--t12)/var(--l16) var(--mono);letter-spacing:0;color:var(--text-3)}
.sbody{margin-top:var(--s3)}
.look,.pat{border-top:1px solid var(--top)}
.look>li,.pat>li{border-bottom:1px solid var(--row)}
.look a{display:grid;grid-template-columns:var(--label) minmax(0,1fr) var(--s4);column-gap:var(--s4);align-items:baseline;margin:0 -12px;padding:var(--s2) var(--s3);text-decoration:none}
.look .where{color:var(--text-2);white-space:nowrap}
.look li[data-flag="undo"] .what{font-weight:500}
.look a:hover,.pat a:hover{background:var(--hover)}
.patterns{margin-bottom:var(--s6)}
.sub-h{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s1) var(--s3);font:500 var(--t14)/var(--l20) var(--sans)}
.sub-h .meta{font-weight:400}
.patterns .help{margin:var(--s1) 0 var(--s3)}
.pat a,.pat .pr{display:grid;grid-template-columns:minmax(0,1fr) 72px var(--s4);column-gap:var(--s4);row-gap:var(--s1);align-items:baseline;margin:0 -12px;padding:var(--s2) var(--s3);text-decoration:none}
.pat .tr{grid-column:1;grid-row:1}
.pat .pf{grid-column:1;grid-row:2;font-size:var(--t13);line-height:var(--l20);color:var(--text-2)}
.pat .pf .fw{margin-right:var(--s2)}
.pat .pf .name,.pat .pf .note{display:inline;margin-right:var(--s2)}
.pat .showing-word{display:block;font-weight:400;color:var(--text-2)}
.pat .cnt{grid-column:2;grid-row:1}
.pat .go{grid-column:3;grid-row:1}
.pat a[aria-current] .cnt{font-weight:500;color:var(--text)}
.cnt{text-align:right;white-space:nowrap}
.go{text-align:right}
.b{color:var(--text-2)}
.a{font-weight:600}
.arr{padding:0 var(--s2);color:var(--text-3)}
.sep{margin-right:var(--s2);color:var(--text-2)}
.showing{margin-bottom:var(--s3);max-width:var(--measure)}
.pager{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);margin-top:var(--s4)}
.pager .pg-t{margin-right:var(--s2)}
.tw{border-top:1px solid var(--top)}
.tabs+.tw{border-top:0}
.tabs+.card{margin-top:var(--s4)}
.region{overflow-x:auto;scroll-padding-left:88px;container-type:inline-size}
.dt{width:100%}
.dt tr::after{content:"";display:table-cell;width:100%;border-bottom:1px solid var(--row)}
.dt tr.has-sub::after{border-bottom-color:transparent}
.dt tr.flagrow::after{background:var(--fill)}
.dt td code,.dt th code,.dt thead .name{white-space:pre;overflow-wrap:normal}
.dt td.stk code{white-space:pre-wrap;overflow-wrap:break-word}
.dt tr.flagrow code{white-space:pre-wrap;overflow-wrap:anywhere}
.dt .sub{width:0}
.dt .sub>p{width:min(var(--measure),100cqi - 100px)}
.dt th,.dt td{padding:var(--s2) var(--s3);border-bottom:1px solid var(--row);vertical-align:top;white-space:nowrap;text-align:left}
.dt thead th{vertical-align:bottom;color:var(--text)}
.dt thead .hl2{display:block;font:500 var(--t12)/var(--l16) var(--sans);color:var(--text-3)}
.dt thead .hl2 .dot,.dt thead .hl2 .type{color:var(--text-3)}
.dt .k{padding-left:0;text-align:right}
.dt tbody .k code{font-weight:600}
.dt .num{text-align:right}
.dt .cn{display:none}
.dt td.same code{color:var(--text-3)}
.dt td.flag{background:var(--fill);box-shadow:inset 3px 0 0 var(--text)}
.dt tr.has-sub>*{border-bottom-color:transparent}
.dt tr.flagrow td{white-space:normal;padding-left:var(--s4)}
.dt tr.flagrow .fw{margin-right:var(--s2)}
.dt tr.flagrow .name{margin-right:var(--s2)}
.dt tr.flagrow .note{display:inline;margin-right:var(--s2)}
.dt .stk{white-space:normal}
.dt .stk code.b,.dt .stk .ag,.dt td.after.stk code,.dt td.before.stk code{display:block;width:40ch}
.dt .stk .ag{font-family:var(--mono)}
.dt .stk .ag .arr{font-family:var(--sans)}
.dt .stk .ag .arr{padding-left:0}
.dt .note{display:block;font-size:var(--t13);line-height:var(--l20);color:var(--text-3)}
.dt td.flag .note,.dt .note.flag{color:var(--text-2)}
.pv{white-space:nowrap}
.dt .pm{display:inline-block;width:var(--s4);margin-right:var(--s2);color:var(--text-2);text-align:left}
.after-rows{margin-top:var(--s3)}
.sbody .help,.after-rows,.receipt dd{max-width:var(--measure)}
.card{width:fit-content;max-width:100%}
.card+.card{margin-top:var(--s5)}
.card-h{padding-bottom:var(--s2);border-bottom:1px solid var(--top);font:500 var(--t14)/var(--l20) var(--sans)}
.card-h code{font-weight:600}
.ct{width:auto;margin-top:var(--s2);border-top:1px solid var(--top)}
.card-h+.ct{margin-top:0;border-top:0}
.ct .cw-n{width:224px}
.ct .cw-v{width:320px}
.ct th,.ct td{padding:var(--s2) var(--s3);border-bottom:1px solid var(--row);vertical-align:top;overflow-wrap:anywhere}
.ct .c1{width:224px;padding-left:0;padding-right:var(--s4)}
.ct thead th{font:500 var(--t12)/var(--l16) var(--sans);color:var(--text-3)}
.ct .c1 .type{margin-left:var(--s2)}
.ct td.before code{color:var(--text-2)}
.ct.upd td.after code{font-weight:600}
.ct td.flag{background:var(--fill);box-shadow:inset 3px 0 0 var(--text)}
.ct .note{display:block;margin-top:var(--s1);font-size:var(--t13);line-height:var(--l20);color:var(--text-3)}
.ct td.flag .note,.ct .note.flag{color:var(--text-2)}
.ct td.flag .fw{margin-left:var(--s2)}
.ct td.flag>.fw:first-child{margin-left:0}
.ut{margin-top:var(--s4)}
.ut+.ut{margin-top:var(--s1)}
.ut .ct{border-top-color:var(--row)}
.tech{margin-top:var(--s6)}
.tl>dt{font:400 var(--t14)/var(--l20) var(--mono);color:var(--text-2)}
.decide{margin-top:var(--s7);padding-top:var(--s5);border-top:2px solid var(--text)}
.decide .sh h2{font:500 var(--t20)/var(--l28) var(--sans);letter-spacing:-.01em}
.decide .sn{top:6px}
.scope{margin-top:var(--s3)}
.unseen{margin-top:var(--s2);max-width:var(--measure);font-weight:500}
.dband{margin:var(--s4) -40px 0;padding:var(--s4) var(--sheet-x);background:var(--fill);font:500 var(--t16)/var(--l24) var(--sans);color:var(--text)}
.dband p{max-width:var(--measure)}
.decide .tabs{margin-top:var(--s5)}
.d-sent{margin-top:var(--s4);max-width:var(--measure)}
.dform{margin-top:var(--s5)}
.dform .lab{margin-bottom:var(--s1)}
.dform .hint{margin-bottom:var(--s2)}
.dform .msg{width:100%;max-width:calc(var(--measure) + 2 * var(--s3));height:auto;min-height:88px;margin:0 -12px var(--s4);padding:var(--s2) var(--s3);border:0;border-bottom:1px solid var(--edge);border-radius:0;background:var(--fill);line-height:var(--l20);resize:none;field-sizing:content}
.dform .msg:hover,.dform .msg:focus{background:var(--fill);box-shadow:inset 0 -1px 0 var(--text)}
.pp{display:flex;align-items:baseline;gap:var(--s3);width:calc(400px + 2 * var(--s3));max-width:calc(100% + 2 * var(--s3));height:40px;margin-inline:-12px;padding:var(--s3) var(--s3) var(--s2);border-bottom:1px solid var(--text);background:var(--fill)}
.pp label{flex:none;font-weight:500;color:var(--text-2)}
.pp input{flex:1 1 auto;min-width:0;height:20px;padding:0;border:0;background:transparent;color:var(--text);font:400 var(--t14)/var(--l20) var(--sans);outline:none}
.pp:hover,.pp:focus-within{background:var(--fill);box-shadow:inset 0 -1px 0 var(--text)}
.pp:focus-within{outline:2px solid var(--text);outline-offset:2px}
.pp.bad{box-shadow:inset 0 -1px 0 var(--text)}
.pp-err{margin-top:var(--s2);max-width:var(--measure)}
.pp-err .fw{margin-right:var(--s2)}
.dform .btn{margin-top:var(--s4)}
.how{margin-top:var(--s4)}
.how p{max-width:var(--measure);color:var(--text-2)}
.copyline{margin-top:var(--s3);max-width:var(--measure)}
.copyline .field{height:auto;max-width:var(--measure);padding:var(--s2) var(--s3);resize:none;white-space:pre-wrap;field-sizing:content}
.tbl{width:100%}
.tbl th,.tbl td{padding:var(--s2) var(--s3);border-bottom:1px solid var(--row);vertical-align:top}
.tbl th:first-child,.tbl td:first-child{padding-left:0}
.tbl th:last-child,.tbl td:last-child{padding-right:0}
.tbl thead th{font:500 var(--t12)/var(--l16) var(--sans);color:var(--text-3);border-bottom-color:var(--rule);white-space:nowrap}
.tbl .num{text-align:right}
.toolbar{display:grid;gap:var(--s4);margin-bottom:var(--s6)}
.status-links{display:flex;flex-wrap:wrap;gap:0 var(--s5);border-bottom:1px solid var(--rule)}
.status-links a{display:inline-flex;align-items:center;min-height:32px;border-bottom:2px solid transparent;color:var(--text-2);text-decoration:none}
.status-links a:hover,.status-links a[aria-current]{color:var(--text)}
.status-links a[aria-current]{border-bottom-color:var(--text)}
.paging{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2);color:var(--text-2)}
.ht tr.r{position:relative}
.ht tr.r:hover td{background:var(--hover)}
.ht tr.r:has(a.stretch:focus-visible){outline:2px solid var(--text);outline-offset:2px}
.ht a.stretch{text-decoration:none}
.ht a.stretch:focus-visible{outline:none}
.ht a.stretch::after{content:"";position:absolute;inset:0}
.ht .t{width:1%;white-space:nowrap;font-size:var(--t13);color:var(--text-3)}
.ht .st{width:1%}
.ht .c{max-width:0}
.ht .c .l1{display:flex;align-items:baseline;gap:var(--s2);white-space:nowrap}
.ht .c .l2{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;max-width:var(--measure);color:var(--text-2)}
.ht .id{width:1%;white-space:nowrap;text-align:right}
.ht .id code{color:var(--text-2);white-space:pre;overflow-wrap:normal}
.ht .id .go{margin-left:var(--s2)}
.ht tr.day th{padding-top:var(--s5);font:500 var(--t12)/var(--l16) var(--sans);color:var(--text-3)}
.ht tbody:first-of-type tr.day:first-child th{padding-top:var(--s3)}
.ht tr.undo .nest{position:relative;display:block;margin-left:var(--s5)}
.ht tr.undo .nest::before{content:"";position:absolute;left:-16px;top:0;width:8px;height:12px;border-left:1px solid var(--edge);border-bottom:1px solid var(--edge)}
.ht tr.has-undo td{border-bottom-color:transparent}
.keep{margin-top:var(--s4)}
.nomatch{padding:var(--s7) 0;max-width:var(--measure)}
.nomatch p+p{margin-top:var(--s2)}
@media (max-width:719px){
 :root{--gut:16px;--sheet-x:16px}
 .meta,.help,.flagline,.pat .pf,.dt .note,.ct .note,.ht .t{font-size:var(--t14)}
 .bar{height:auto}
 .bar-in{display:grid;grid-template-columns:auto minmax(0,1fr) auto;column-gap:var(--s3);row-gap:0}
 .brand{height:48px}
 .lock{grid-column:3;grid-row:1}
 .nav{grid-column:1/-1;grid-row:2;height:44px;margin:0 -16px;padding:0 var(--gut);border-top:1px solid var(--row)}
 .btn,.btn.sm,.field{height:44px}
 .lock .btn{height:32px;position:relative}
 .lock .btn::after{content:"";position:absolute;inset:-6px 0}
 .pp{height:44px;padding-top:var(--s4)}
 summary.disc{min-height:44px}
 .tabs a{height:44px}
 .status-links a{min-height:44px}
 .page{padding-top:var(--s5)}
 .head{margin-bottom:var(--s5)}
 .sheet{padding:var(--s5) var(--sheet-x)}
 .band,.dband{margin:var(--s4) -16px 0}
 .lg{grid-template-columns:minmax(0,1fr);row-gap:var(--s1)}
 .lg>dd+dt{margin-top:var(--s2)}
 .s-top{grid-template-columns:minmax(0,1fr)}
 .s-top .stamp{margin-top:var(--s3);justify-self:start}
 .s-top .to{display:none}
 .to-m{display:inline;font-weight:500}
 .sentence .name{white-space:pre-wrap;overflow-wrap:anywhere}
 .sn{display:none}
 .irow{grid-template-columns:104px minmax(0,1fr);column-gap:var(--s3)}
 .l1{grid-column:1/-1;grid-row:2}
 .l2{grid-column:1/-1;grid-row:3;display:block;-webkit-line-clamp:none;overflow:visible}
 .l1 .dot{display:none}
 .irow .when{grid-column:2;grid-row:1;text-align:right;white-space:normal}
 .irow.wait .l1{grid-row:1}
 .irow.wait .l2{grid-column:1/-1;grid-row:2}
 .look a{grid-template-columns:minmax(0,1fr) var(--s4);row-gap:var(--s1)}
 .look .where,.look .what{grid-column:1}
 .look .go{grid-column:2;grid-row:1}
 .rows .tabs{display:none}
 .tabs+.tw{border-top:1px solid var(--top)}
 .region{overflow:visible}
 .dt tr::after{display:none}
 .dt .sub,.dt .sub>p{width:auto}
 .dt td code,.dt th code,.dt td.stk code{white-space:pre-wrap;overflow-wrap:anywhere}
 .dt .stk code.b,.dt .stk .ag,.dt td.after.stk code,.dt td.before.stk code{width:auto;max-width:var(--measure)}
 .dt td.after.stk code,.dt td.before.stk code{display:inline}
 .dt,.dt tbody,.dt tr,.dt th,.dt td{display:block}
 .dt{width:100%}
 .dt thead{display:none}
 .dt tbody tr{display:grid;grid-template-columns:64px minmax(0,1fr);row-gap:var(--s2);padding:var(--s3) 0;border-bottom:1px solid var(--row)}
 .dt tbody tr.has-sub{padding-bottom:var(--s1);border-bottom-color:transparent}
 .dt tbody tr.flagrow{padding-top:0}
 .dt th,.dt td{padding:0;border:0;white-space:normal;text-align:left}
 .dt tr.has-sub>*{border:0}
 .dt .k{grid-column:1;grid-row:1;text-align:left}
 .dt td{grid-column:2;min-width:0}
 .dt td.num{text-align:left}
 .dt .cn{display:block;font:400 var(--t12)/var(--l16) var(--mono);color:var(--text-3)}
 .dt code{overflow-wrap:anywhere}
 .dt .pstk code.b,.dt .pstk .ag{display:block}
 .dt .pstk .ag .arr{padding-left:0}
 .dt td.flag{margin-left:-12px;padding:var(--s1) var(--s3)}
 .dt tr.flagrow td.flag{padding:var(--s2) var(--s3)}
 .dt .pm{margin-right:var(--s1)}
 .card{width:auto}
 .ct,.ct tbody,.ct tr,.ct th,.ct td{display:block;width:auto}
 .ct thead,.ct colgroup{display:none}
 .ct .c1{width:auto}
 .ct tr{padding:var(--s2) 0;border-bottom:1px solid var(--row)}
 .ct th,.ct td{padding:var(--s1) 0;border:0}
 .ct .c1{font:400 var(--t12)/var(--l16) var(--mono);color:var(--text-3)}
 .ct .c1 .name{font:400 var(--t12)/var(--l16) var(--mono)}
 .ct td.flag{padding:var(--s1) var(--s3)}
 .ct.upd td.after::before{content:"\2192";padding-right:var(--s2);color:var(--text-3)}
 .pager .pg-t{flex-basis:100%;margin-right:0}
 .dform .msg,.pp{width:calc(100% + 2 * var(--s3))}
 .decide .btn{width:100%}
 .paging{width:100%;justify-content:space-between}
 .status-links{flex-wrap:nowrap;overflow-x:auto;gap:0 var(--s4);scrollbar-width:none}
 .ht thead{display:none}
 .ht,.ht tbody{display:block}
 .ht tr.r{display:grid;grid-template-columns:104px minmax(0,1fr) auto;column-gap:var(--s3);row-gap:var(--s1);padding:var(--s3) 0;border-bottom:1px solid var(--row)}
 .ht tr.r td{display:block;padding:0;border:0;width:auto;max-width:none}
 .ht .st{grid-column:1;grid-row:1}
 .ht .id{grid-column:2;grid-row:1;text-align:left}
 .ht .t{grid-column:3;grid-row:1}
 .ht .c{grid-column:1/-1;grid-row:2}
 .ht .c .l1{white-space:normal;flex-wrap:wrap}
 .ht .c .l2{display:block;-webkit-line-clamp:none;overflow:visible}
 .ht tr.day{display:block}
 .ht tr.day th{display:block;padding:var(--s5) 0 var(--s2)}
 .ht tr.undo{padding-left:var(--s6)}
 .ht tr.undo .nest{margin-left:0}
 .ht tr.undo .nest::before{display:none}
 .unlock-col{max-width:none}
 .glow{background:radial-gradient(ellipse 420px 300px at 50% 112% in oklab,rgb(var(--rose) / .40) 0%,rgb(var(--mauve) / .24) 30%,rgb(var(--plum) / .14) 60%,rgb(var(--plum) / 0) 100%)}
}
@media (max-width:479px){
 .dbl{grid-column:1/-1;grid-row:2;padding-bottom:var(--s2)}
 .nav{grid-row:3}
}
@media (forced-colors:active){
 .glow{display:none}
 .sheet,.band,.dband{border:1px solid CanvasText}
 .badge{border:1px solid CanvasText}
 .badge-approved{border-style:dotted}
 .badge-stale{border-style:dashed}
 .badge-not-applied{border:3px double CanvasText;background:none}
 .badge-applied,.badge-unknown,.badge-rejected{forced-color-adjust:none}
 .badge-applied{background:Canvas;color:Highlight;border-color:Highlight}
 .badge-unknown{background:CanvasText;color:Canvas;border-color:CanvasText}
 .badge-rejected{background:GrayText;color:Canvas;border-color:GrayText}
 .tabs a,.nav a,.status-links a{border-bottom-color:Canvas}
 .tabs a[aria-current],.nav a[aria-current],.status-links a[aria-current]{border-bottom-color:Highlight;border-bottom-width:4px}
 .dbox::before,.dbox::after{background:CanvasText;forced-color-adjust:none}
 span.btn{border:1px dashed GrayText;color:GrayText}
 .dt td.flag,.ct td.flag{border-left:3px solid CanvasText}
 .pp{border-bottom:1px solid CanvasText}
 .stamp{border-color:CanvasText}
}
"#;

/// The base64 SHA-256 of the stylesheet, for the Content-Security-Policy header.
pub fn css_hash() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| crate::util::base64_std(&crate::util::sha256(CSS.as_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// The rules of the stylesheet as (selector, declarations), with @media wrappers
    /// flattened and @font-face blocks left out. Comments are not allowed in it.
    fn rules(css: &str) -> Vec<(String, Vec<(String, String)>)> {
        assert!(!css.contains("/*"), "the stylesheet holds no comments (it is sent on every page)");
        let mut out = Vec::new();
        let mut rest = css;
        let mut stack: Vec<String> = Vec::new();
        loop {
            let open = rest.find('{');
            let close = rest.find('}');
            match (open, close) {
                (Some(o), c) if c.is_none_or(|c| o < c) => {
                    let head = rest[..o].trim().to_string();
                    rest = &rest[o + 1..];
                    if head.starts_with("@media") || head.starts_with("@supports") {
                        stack.push(head);
                        continue;
                    }
                    let end = rest.find('}').expect("closed rule");
                    let body = &rest[..end];
                    rest = &rest[end + 1..];
                    if head.starts_with("@font-face") || head.starts_with("@keyframes") {
                        continue;
                    }
                    let mut declarations = Vec::new();
                    for d in split_declarations(body) {
                        if let Some((p, v)) = d.split_once(':') {
                            declarations.push((p.trim().to_string(), v.trim().to_string()));
                        }
                    }
                    out.push((head, declarations));
                }
                (_, Some(c)) => {
                    rest = &rest[c + 1..];
                    stack.pop();
                }
                _ => break,
            }
        }
        out
    }

    /// Declarations split at semicolons that are not inside parentheses or quotes.
    fn split_declarations(body: &str) -> Vec<String> {
        let mut out = Vec::new();
        let (mut depth, mut quote, mut current) = (0, false, String::new());
        for c in body.chars() {
            match c {
                '"' => quote = !quote,
                '(' if !quote => depth += 1,
                ')' if !quote => depth -= 1,
                ';' if depth == 0 && !quote => {
                    out.push(std::mem::take(&mut current));
                    continue;
                }
                _ => {}
            }
            current.push(c);
        }
        if !current.trim().is_empty() {
            out.push(current);
        }
        out
    }

    /// Every custom property, with each value it is given anywhere (the phone redefines some).
    fn tokens(css: &str) -> HashMap<String, Vec<String>> {
        let mut out: HashMap<String, Vec<String>> = HashMap::new();
        for (_, declarations) in rules(css) {
            for (p, v) in declarations {
                if p.starts_with("--") {
                    out.entry(p).or_default().push(v);
                }
            }
        }
        out
    }

    /// A value with every var() replaced, once for each value the token can take.
    fn resolve(value: &str, tokens: &HashMap<String, Vec<String>>) -> Vec<String> {
        let Some(at) = value.find("var(--") else { return vec![value.to_string()] };
        let end = at + value[at..].find(')').expect("closed var()");
        let name = &value[at + 4..end];
        let choices = tokens.get(name).unwrap_or_else(|| panic!("{name} is not defined"));
        choices.iter().flat_map(|c| resolve(&format!("{}{}{}", &value[..at], c, &value[end + 1..]), tokens)).collect()
    }

    const SIZES: [&str; 6] = ["12px", "13px", "14px", "16px", "20px", "24px"];
    const LINES: [&str; 5] = ["16px", "20px", "24px", "28px", "32px"];
    const WEIGHTS: [&str; 3] = ["400", "500", "600"];
    const SPACES: [&str; 8] = ["0", "4px", "8px", "12px", "16px", "24px", "32px", "48px"];
    const RADII: [&str; 4] = ["0", "3px", "6px", "8px"];

    /// A space on the scale, or its negative (a whole-row link reaches into the gutter).
    fn on_spacing_scale(v: &str, selector: &str) -> bool {
        let bare = v.strip_prefix('-').unwrap_or(v);
        if SPACES.contains(&bare) || v == "auto" {
            return true;
        }
        // The sheet's side padding is 40px (design section 24.2), and the bands inside
        // the sheet reach out to its edges.
        bare == "40px" && (selector.contains(".sheet") || selector.contains("band"))
    }

    /// Every declaration of a stylesheet whose size, weight, line height, letter spacing,
    /// margin, padding, gap or radius is not on the system's scale.
    fn off_scale(css: &str) -> Vec<String> {
        let tokens = tokens(css);
        let mut wrong = Vec::new();
        for (selector, declarations) in rules(css) {
            for (property, raw) in &declarations {
                if property.starts_with("--") {
                    continue;
                }
                for value in resolve(raw, &tokens) {
                    let mut check = |what: &str, v: &str, ok: bool| {
                        if !ok {
                            wrong.push(format!("{selector} {{{property}:{raw}}}: {what} {v}"));
                        }
                    };
                    match property.as_str() {
                        "font-size" => check("size", &value, SIZES.contains(&value.as_str()) || value == ".9em"),
                        "line-height" => check("line height", &value, LINES.contains(&value.as_str())),
                        "font-weight" => check("weight", &value, WEIGHTS.contains(&value.as_str()) || value == "inherit"),
                        "font" => {
                            // weight size/line family
                            let parts: Vec<&str> = value.split_whitespace().collect();
                            check("weight", parts[0], WEIGHTS.contains(&parts[0]));
                            let (size, line) = parts[1].split_once('/').expect("size/line");
                            check("size", size, SIZES.contains(&size));
                            check("line height", line, LINES.contains(&line));
                        }
                        "letter-spacing" => check("letter spacing", &value, value == "0" || value == "-.01em"),
                        p if p.starts_with("margin") || p.starts_with("padding") || p.ends_with("gap") => {
                            for v in value.split_whitespace() {
                                // calc(100% + 16px) hangs the section numbers in the margin.
                                let v = v.trim_start_matches("calc(100%").trim_end_matches(')');
                                if v == "+" || v.is_empty() {
                                    continue;
                                }
                                if v.ends_with("vh") {
                                    // The unlock column sits at about a third of the window's height.
                                    check("space", v, selector.contains("unlock"));
                                    continue;
                                }
                                check("space", v, on_spacing_scale(v, &selector));
                            }
                        }
                        p if p.contains("radius") => {
                            for v in value.split_whitespace() {
                                check("radius", v, RADII.contains(&v));
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        wrong
    }

    #[test]
    fn the_stylesheet_uses_only_the_sizes_weights_spaces_and_radii_of_the_system() {
        // Design section 24.2 (revision-1.md section A): type, spacing and radius scales.
        let wrong = off_scale(CSS);
        assert!(wrong.is_empty(), "values off the scale:\n{}", wrong.join("\n"));
        // The check finds what it is for.
        let bad = ":root{--x:15px}\n.a{font-size:var(--x)}\n.b{font:700 14px/20px x}\n.c{padding:0 10px}\n.d{border-radius:4px}\n.e{gap:5px}\n.f{line-height:1.5}\n.g{margin:-40px}";
        assert_eq!(off_scale(bad).len(), 7, "{:?}", off_scale(bad));
    }

    /// The relative luminance of an sRGB colour.
    fn luminance([r, g, b]: [f64; 3]) -> f64 {
        let c = |v: f64| {
            let v = v / 255.0;
            if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b)
    }

    fn ratio(a: [f64; 3], b: [f64; 3]) -> f64 {
        let (x, y) = (luminance(a), luminance(b));
        (x.max(y) + 0.05) / (x.min(y) + 0.05)
    }

    /// A colour as the stylesheet writes it (#rrggbb, or rgb(r g b / a) laid over `ground`).
    fn colour(text: &str, ground: [f64; 3]) -> [f64; 3] {
        if let Some(hex) = text.strip_prefix('#') {
            let n = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap() as f64;
            return [n(0), n(2), n(4)];
        }
        let inner = text.strip_prefix("rgb(").and_then(|t| t.strip_suffix(')')).unwrap_or_else(|| panic!("colour {text}"));
        let (rgb, alpha) = inner.split_once('/').map(|(c, a)| (c, a.trim().parse::<f64>().unwrap())).unwrap_or((inner, 1.0));
        let v: Vec<f64> = rgb.split_whitespace().map(|x| x.parse().unwrap()).collect();
        [0, 1, 2].map(|i| v[i] * alpha + ground[i] * (1.0 - alpha))
    }

    /// Where each colour of text, and each border of a field, a button or a focus ring,
    /// sits (design section 24.2): one dark theme, so one set of pairs, on the desk, on the
    /// raised panel (and the fields), and on the fill of a flagged cell and a status band.
    /// The test below also checks that every colour the stylesheet gives to text or to a
    /// border is listed here, so none goes untested. (foreground token, ground token, ratio)
    const PAIRS: &[(&str, &str, f64)] = &[
        // Text.
        ("--text", "--desk", 4.5),
        ("--text-2", "--desk", 4.5),
        ("--text-3", "--desk", 4.5),
        ("--text", "--raised", 4.5),
        ("--text-2", "--raised", 4.5),
        ("--text-3", "--raised", 4.5),
        ("--text", "--fill", 4.5),
        ("--text-2", "--fill", 4.5),
        ("--text-3", "--fill", 4.5),
        ("--green", "--desk", 4.5),
        ("--green", "--raised", 4.5),
        // The one filled button, the unknown badge and the skip link: dark text on white;
        // the rejected badge: white on grey.
        ("--desk", "--text", 4.5),
        ("--text", "--grey-fill", 4.5),
        // Borders of fields and buttons, focus rings, the rule above Decide, the flag bar.
        ("--edge", "--desk", 3.0),
        ("--edge", "--raised", 3.0),
        ("--edge", "--fill", 3.0),
        ("--text", "--desk", 3.0),
        ("--text", "--raised", 3.0),
        ("--text", "--fill", 3.0),
        ("--text-2", "--desk", 3.0),
        ("--text-2", "--raised", 3.0),
    ];

    #[test]
    fn every_text_and_control_border_colour_has_the_contrast_it_needs_on_its_ground() {
        // WCAG 2.2 AA: 4.5:1 for text, 3:1 for the borders of fields and buttons and for
        // focus rings (design section 24.2 and decisions, "Accessibility").
        let tokens = tokens(CSS);
        let first = |name: &str| tokens.get(name).unwrap_or_else(|| panic!("{name} is not defined"))[0].clone();
        let mut failures = Vec::new();
        for (fg, ground, min) in PAIRS {
            let g = colour(&first(ground), [0.0; 3]);
            let f = colour(&first(fg), g);
            let r = ratio(f, g);
            if r + 1e-9 < *min {
                failures.push(format!("{fg} on {ground}: {r:.2}, needs {min}"));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
        // The measure is right: black on white is 21:1, and the grey of the rejected badge
        // would fail as text on the desk.
        assert!((ratio([0.0; 3], [255.0; 3]) - 21.0).abs() < 1e-9);
        assert!(ratio(colour(&first("--grey-fill"), [0.0; 3]), colour(&first("--desk"), [0.0; 3])) < 4.5);
        // Every colour given to text or to a border is one the list above checks.
        let listed: Vec<&str> = PAIRS.iter().map(|p| p.0).collect();
        let mut unlisted = Vec::new();
        for (selector, declarations) in rules(CSS) {
            for (property, value) in &declarations {
                let is_text = property == "color";
                let is_border = property.starts_with("border") && (property.ends_with("color") || property == "border" || property.starts_with("border-") && !property.contains("radius") && !property.contains("width") && !property.contains("style") && !property.contains("collapse") && !property.contains("spacing"));
                let is_ring = property == "outline" || property == "outline-color";
                if !(is_text || is_border || is_ring) {
                    continue;
                }
                for token in value.split("var(").skip(1).map(|t| &t[..t.find(')').unwrap()]) {
                    // Rules and separator lines of tables and lists are not controls.
                    let decorative = ["--row", "--rule", "--top", "--grey-fill"].contains(&token);
                    if !decorative && !listed.contains(&token) {
                        unlisted.push(format!("{selector} {{{property}:{value}}}"));
                    }
                }
                for literal in ["#e4e4e7", "#27272a"] {
                    if value.contains(literal) && is_text {
                        unlisted.push(format!("{selector} {{{property}:{value}}}"));
                    }
                }
            }
        }
        assert!(unlisted.is_empty(), "colours of text or borders the contrast list does not check:\n{}", unlisted.join("\n"));
    }

    /// The selectors of every element that shows a database value or a name: every code
    /// element (cells, keys, pattern values, values quoted in a sentence), `.v` (the agent's
    /// reason, the person's message) and `.name` (design section 24.12).
    const VALUE_SELECTORS: [&str; 3] = ["code", ".v", ".name"];

    /// Whether a selector's last compound part applies to one of the value selectors.
    fn targets_values(selector: &str) -> bool {
        selector.split(',').any(|part| {
            let last = part.trim().rsplit([' ', '>', '+', '~']).next().unwrap_or("");
            // A pseudo-element (the token drawn for null and empty text) is not the value.
            if last.contains("::") {
                return false;
            }
            // The compound's element and its classes, without pseudo-classes or attributes.
            let compound = last.split([':', '[']).next().unwrap_or("");
            let mut parts = compound.split('.');
            let element = parts.next().unwrap_or("");
            let classes: Vec<&str> = parts.collect();
            VALUE_SELECTORS.iter().any(|v| match v.strip_prefix('.') {
                Some(class) => classes.contains(&class),
                None => element == *v,
            })
        })
    }

    #[test]
    fn every_value_keeps_its_white_space_in_every_view() {
        // Design section 24.12: two spaces, a tab or a line break inside a value are shown as
        // they are, so no rule may collapse them on an element that shows a value or a name.
        let all = rules(CSS);
        for v in VALUE_SELECTORS {
            let kept = all.iter().any(|(selector, declarations)| {
                selector.split(',').any(|p| p.trim() == v)
                    && declarations.iter().any(|(p, x)| p == "white-space" && x == "pre-wrap")
                    && declarations.iter().any(|(p, x)| p == "overflow-wrap" && x == "anywhere")
            });
            assert!(kept, "no rule gives {v} white-space:pre-wrap and overflow-wrap:anywhere");
        }
        for (selector, declarations) in &all {
            for (p, x) in declarations {
                if p == "white-space" && targets_values(selector) {
                    assert!(x == "pre-wrap" || x == "pre", "{selector} sets white-space:{x} on a value");
                }
            }
        }
    }

    #[test]
    fn the_rules_the_reviews_of_the_built_pages_asked_for_are_in_the_stylesheet() {
        // Design section 24.13: what the markup cannot show.
        let all = rules(CSS);
        let has = |selector: &str, property: &str, value: &str| all.iter().any(|(s, d)| s == selector && d.iter().any(|(p, v)| p == property && v == value));
        assert!(has(".ht .id code", "white-space", "pre") && has(".ht .id code", "overflow-wrap", "normal"), "M1: a History id stays on one line");
        assert!(!CSS.contains("text-overflow:ellipsis"), "AR4: the database label is never cut");
        let forced = &CSS[CSS.find("@media (forced-colors:active){").expect("a forced-colours block")..];
        let forced = &forced[..forced.find("\n}\n").expect("closed")];
        for rule in [
            // F2: the current tab is marked by width and Highlight, the others by nothing.
            ".tabs a,.nav a,.status-links a{border-bottom-color:Canvas}",
            ".tabs a[aria-current],.nav a[aria-current],.status-links a[aria-current]{border-bottom-color:Highlight;border-bottom-width:4px}",
            // AR1: the disclosure's plus and minus survive.
            ".dbox::before,.dbox::after{background:CanvasText;forced-color-adjust:none}",
        ] {
            assert!(forced.contains(rule), "{rule}");
        }
    }

    #[test]
    fn the_rules_of_the_reopened_decisions_are_in_the_stylesheet() {
        // Design section 24.14.
        let all = rules(CSS);
        let has = |selector: &str, property: &str, value: &str| all.iter().any(|(s, d)| s == selector && d.iter().any(|(p, v)| p == property && v == value));
        // D10: no ring around a section heading reached by a link; cells keep theirs (A8).
        assert!(has("h2:target", "outline", "none"), "D10");
        assert!(has(":target", "outline", "2px solid var(--text)") && has(":target", "outline-offset", "2px"), "the ring on other targets");
        // S3: cards as wide as their columns, 224, 320 and 320 pixels by classes, the top rule
        // on the heading, and no colgroup in the phone's blocks.
        assert!(has(".ct", "width", "auto") && !all.iter().any(|(s, d)| s == ".ct" && d.iter().any(|(p, _)| p == "table-layout")), "S3: .ct{{width:auto}}");
        assert!(has(".ct .cw-n", "width", "224px") && has(".ct .cw-v", "width", "320px"), "S3: the widths");
        assert!(has(".card-h", "border-bottom", "1px solid var(--top)") && has(".card-h", "padding-bottom", "var(--s2)"), "S3: the rule on the heading");
        assert!(has(".card-h+.ct", "border-top", "0") && has(".card-h+.ct", "margin-top", "0"), "S3: none on the table under it");
        assert!(has(".ct thead,.ct colgroup", "display", "none"), "S3: the phone's blocks have no header row and no columns");
        // D1: the sentence opens the sheet, level with what is at its right.
        assert!(has(".s-top", "align-items", "baseline"));
        assert!(!all.iter().any(|(s, d)| s == ".sentence" && d.iter().any(|(p, _)| p.starts_with("margin"))), "D1: nothing above the sentence to keep a space from");
        // D4: a Waiting row has no badge column.
        assert!(has(".irow.wait", "grid-template-columns", "minmax(0,1fr) auto"));
    }

    /// The rules inside one @media block, as written.
    fn block(css: &str, head: &str) -> String {
        let at = css.find(head).unwrap_or_else(|| panic!("no {head}"));
        let rest = &css[at..];
        rest[..rest.find("\n}\n").expect("closed")].to_string()
    }

    #[test]
    fn the_rules_of_the_second_review_of_the_built_pages_are_in_the_stylesheet() {
        // Design section 24.15.
        let all = rules(CSS);
        let has = |selector: &str, property: &str, value: &str| all.iter().any(|(s, d)| s == selector && d.iter().any(|(p, v)| p == property && v == value));
        let phone = block(CSS, "@media (max-width:719px){");
        // M1: no real column takes the slack; a generated filler does, with the row's rule, the
        // sub-row's fill and no rule under a row with sub-rows. Short values and column names stay
        // on one line; a long value wraps at word boundaries inside 40 characters; a sub-row's
        // note wraps anywhere. The phone has no filler and wraps every value as before.
        assert!(!CSS.contains(".dt tr>:last-child{width:100%}"), "M1: the last column no longer takes the slack");
        assert!(CSS.contains("\n.dt tr::after{content:\"\";display:table-cell;width:100%;border-bottom:1px solid var(--row)}\n"), "M1: the filler");
        assert!(has(".dt tr.has-sub::after", "border-bottom-color", "transparent") && has(".dt tr.flagrow::after", "background", "var(--fill)"));
        assert!(has(".dt td code,.dt th code,.dt thead .name", "white-space", "pre") && has(".dt td code,.dt th code,.dt thead .name", "overflow-wrap", "normal"));
        assert!(has(".dt td.stk code", "white-space", "pre-wrap") && has(".dt td.stk code", "overflow-wrap", "break-word"));
        assert!(has(".dt tr.flagrow code", "white-space", "pre-wrap") && has(".dt tr.flagrow code", "overflow-wrap", "anywhere"));
        // A sub-row's words take no width from the columns and wrap at the measure, within the
        // rows' scroll region.
        assert!(has(".dt .sub", "width", "0") && has(".dt .sub>p", "width", "min(var(--measure),100cqi - 100px)"));
        assert!(has(".region", "container-type", "inline-size"));
        assert!(has(".dt .stk code.b,.dt .stk .ag,.dt td.after.stk code,.dt td.before.stk code", "width", "40ch"), "M1: 40 characters");
        assert!(has(".dt .stk .ag", "font-family", "var(--mono)"), "M1: the 40 characters of the after side are the value's own");
        for rule in [
            " .dt tr::after{display:none}\n",
            " .dt .sub,.dt .sub>p{width:auto}\n",
            " .dt td code,.dt th code,.dt td.stk code{white-space:pre-wrap;overflow-wrap:anywhere}\n",
            " .dt .stk code.b,.dt .stk .ag,.dt td.after.stk code,.dt td.before.stk code{width:auto;max-width:var(--measure)}\n",
            " .dt td.after.stk code,.dt td.before.stk code{display:inline}\n",
        ] {
            assert!(phone.contains(rule), "M1, the phone: {rule}");
        }
        // M3: the preview hides while its disclosure is open, which then says Show less.
        assert!(has(":has(> details.more[open]) > code.cut", "display", "none"));
        assert!(has("details.more .c,details.more[open] .o", "display", "none") && has("details.more[open] .c", "display", "inline"));
        // S1: a badge is as wide as its word, except in History's column.
        assert!(!all.iter().any(|(s, d)| s == ".badge" && d.iter().any(|(p, _)| p == "min-width")) && has(".ht .badge", "min-width", "104px"));
        // S2: a card is as wide as its rows, so its heading rule ends where they do.
        assert!(has(".card", "width", "fit-content") && has(".card", "max-width", "100%"));
        assert!(phone.contains(" .card{width:auto}\n"), "S2: the phone's cards stay as wide as the sheet");
        // S4: the fields are filled and their fill and ring reach 12 pixels past the text.
        assert!(has(".pp", "margin-inline", "-12px") && has(".pp", "padding", "var(--s3) var(--s3) var(--s2)") && has(".pp", "background", "var(--fill)"));
        assert!(has(".dform .msg", "margin", "0 -12px var(--s4)") && has(".dform .msg", "background", "var(--fill)") && has(".dform .msg", "resize", "none") && has(".dform .msg", "field-sizing", "content"));
        assert!(has(".copyline .field", "field-sizing", "content"), "S4: the sentence for the agent is as tall as its text");
        // S7, S8 and S13 on the phone.
        assert!(phone.contains(" .dt td.flag{margin-left:-12px;"), "S7");
        assert!(phone.contains(" .status-links{flex-wrap:nowrap;overflow-x:auto;gap:0 var(--s4);scrollbar-width:none}\n"), "S8");
        assert!(phone.contains(" .l1 .dot{display:none}\n"), "S13");
        // S9, S10 and S11.
        assert!(has(".ut+.ut", "margin-top", "var(--s1)"));
        assert!(has(".digest", "display", "inline-block") && has(".digest", "max-width", "32ch") && has(".digest", "overflow-wrap", "anywhere"));
        assert!(has(".nw", "white-space", "nowrap"));
        // A row that is gone, at the top of its card: its word box at the start of the cell.
        assert!(has(".ct td.flag>.fw:first-child", "margin-left", "0"));
    }

    #[test]
    fn the_typefaces_are_served_under_a_hash_of_their_content() {
        for f in &FONTS {
            let hash = crate::util::hex(&crate::util::sha256(f.bytes));
            assert!(f.path.ends_with(&format!("-{}.woff2", &hash[..12])), "{} has the hash {}", f.path, &hash[..12]);
            assert!(CSS.contains(&format!("url(\"{}\")", f.path)), "the stylesheet names {}", f.path);
            assert_eq!(&f.bytes[..4], b"wOF2");
        }
        assert!(font("/fonts/nothing.woff2").is_none());
    }

    #[test]
    fn the_style_hash_is_stable() {
        assert_eq!(css_hash().len(), 44);
        assert!(css_hash().ends_with('='));
    }
}
