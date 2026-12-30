# The AgentHub globe

The homepage uses a static orthographic map with a CSS conversation and an SVG flight path. London and Cape Town are illustration locations. They do not represent current users, traffic or the placement of replicas.

The renderer samples [public-domain Natural Earth land data](https://www.naturalearthdata.com/about/terms-of-use/) via [world-atlas](https://github.com/topojson/world-atlas). It runs separately from the website build. To regenerate the two AVIF sizes, install ImageMagick with AVIF support and run these commands from this directory.

```sh
npm install --prefix . --no-save --package-lock=false d3-geo@3.1.2 world-atlas@2.0.2 topojson-client@3.1.0 @napi-rs/canvas@1.2.1
node world.mjs
```

The geometric mark is in `public/favicon.svg`. The two self-hosted font licences are in `public/fonts`. The social preview uses the same homepage lettering, illustration and example.
