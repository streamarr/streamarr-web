# Changelog

## 0.1.0 (2026-12-26)


### Changes

* clear the typed password when the server refuses a sign-in ([#331](https://github.com/streamarr/streamarr-web/issues/331)) ([3e6a476](https://github.com/streamarr/streamarr-web/commit/3e6a4768bd0067b3056785b373a023498493735c))
* enforce a Content Security Policy in the production web app ([#311](https://github.com/streamarr/streamarr-web/issues/311)) ([71529a7](https://github.com/streamarr/streamarr-web/commit/71529a7374178b02f26f1cb057f31b59cc10a4a3))
* highlight a library card when the pointer is over it or it has keyboard focus ([#320](https://github.com/streamarr/streamarr-web/issues/320)) ([d82805d](https://github.com/streamarr/streamarr-web/commit/d82805de3b15485f0e9f90bff99ab639a3ef83b3))
* keep Recently added right during long reads and partial failures ([#325](https://github.com/streamarr/streamarr-web/issues/325)) ([042cce0](https://github.com/streamarr/streamarr-web/commit/042cce05d77a51e973455810a02b5d4e3ab8da7e))
* keep the keyboard focus in an open player menu when the focused item goes away ([#333](https://github.com/streamarr/streamarr-web/issues/333)) ([2fba22f](https://github.com/streamarr/streamarr-web/commit/2fba22f7189dbbad75847de0aa70c7105b2b7769))
* keep the keyboard focus in the player's controls when an open menu closes by itself ([#338](https://github.com/streamarr/streamarr-web/issues/338)) ([02cf8db](https://github.com/streamarr/streamarr-web/commit/02cf8db4bae29172f7236f4038f4b71b8140e239))
* offer no other Household in the picker of a linked Device ([#358](https://github.com/streamarr/streamarr-web/issues/358)) ([20e2599](https://github.com/streamarr/streamarr-web/commit/20e25998307e79787fb37a0698dc1dda42dd3670))
* remove an item only when the server says it is gone ([#327](https://github.com/streamarr/streamarr-web/issues/327)) ([a4a57f2](https://github.com/streamarr/streamarr-web/commit/a4a57f2912a060da046515137e5dd989951e6edd))
* serve the web release and its policy through Caddy ([#314](https://github.com/streamarr/streamarr-web/issues/314)) ([bcfc143](https://github.com/streamarr/streamarr-web/commit/bcfc1436a88c0c42e069620c6d1a73cd97826c37))
* show Recently added media on Home and keep it live ([#319](https://github.com/streamarr/streamarr-web/issues/319)) ([cac606f](https://github.com/streamarr/streamarr-web/commit/cac606fdea50de1e69301fd36f42a05fabdc4d18))
* show sign-in waits and remember the browser after a reset ([#313](https://github.com/streamarr/streamarr-web/issues/313)) ([d568711](https://github.com/streamarr/streamarr-web/commit/d568711e34ab9f05b15dac236d177f0f962bd267))
* show the new Streamarr logo in the README ([#322](https://github.com/streamarr/streamarr-web/issues/322)) ([e504149](https://github.com/streamarr/streamarr-web/commit/e504149bd5d68b1c71c2575234d463072164f0ec))
* start Auto on the lowest variant when the first segment cannot start in time ([#236](https://github.com/streamarr/streamarr-web/issues/236)) ([8b6ca82](https://github.com/streamarr/streamarr-web/commit/8b6ca82bacc1ab8ee0404e170b97014d7fb2bf03))
* start Auto on the variant that the server lists first ([#223](https://github.com/streamarr/streamarr-web/issues/223)) ([190c11c](https://github.com/streamarr/streamarr-web/commit/190c11c94560ce8fa8a1ca0e519d1ad654dd670f))


### Refactoring

* cite ADR 0086 for the viewer's HDR choice ([#321](https://github.com/streamarr/streamarr-web/issues/321)) ([6814272](https://github.com/streamarr/streamarr-web/commit/6814272efe0966c8ee94c0b5e0f3d1c85bed2eae))
* connect the 7.1 page's audio graph before its stream ([#329](https://github.com/streamarr/streamarr-web/issues/329)) ([e432529](https://github.com/streamarr/streamarr-web/commit/e4325291a917951acaa6d4acfdb00ff9e0796567))
* find callers with a text search instead of GitNexus ([#317](https://github.com/streamarr/streamarr-web/issues/317)) ([c7407ff](https://github.com/streamarr/streamarr-web/commit/c7407ff6a6b33618e130cf1fb0947de793d8f7ac))
* get Java from Zulu in the web image check ([#334](https://github.com/streamarr/streamarr-web/issues/334)) ([4cb7918](https://github.com/streamarr/streamarr-web/commit/4cb791837dbdd8c1e6e081ba31a293d0297c5bf5))
* keep Prettier off the release manifest ([#337](https://github.com/streamarr/streamarr-web/issues/337)) ([248b878](https://github.com/streamarr/streamarr-web/commit/248b878dad92825cb5b74ffd04306aa40e567e27))
* limit each glossary _Avoid_ list to its own concept ([#376](https://github.com/streamarr/streamarr-web/issues/376)) ([a21d728](https://github.com/streamarr/streamarr-web/commit/a21d728a4169668704b046a64a484930bd4e84c8))
* pause for watchFrom only after the player asked to play ([#330](https://github.com/streamarr/streamarr-web/issues/330)) ([b453842](https://github.com/streamarr/streamarr-web/commit/b4538422dc2becb7e9f40969c6b1ae610a5f074c))
* split the browser suite into three jobs ([#374](https://github.com/streamarr/streamarr-web/issues/374)) ([19368dc](https://github.com/streamarr/streamarr-web/commit/19368dc122c8bd5dd3672df65c31a542f130eb1b))
* start both tracks of the shared HLS fixture at zero ([#328](https://github.com/streamarr/streamarr-web/issues/328)) ([6c24c25](https://github.com/streamarr/streamarr-web/commit/6c24c25b5f8d1a0b3d0e355751aece4ab05c5025))
