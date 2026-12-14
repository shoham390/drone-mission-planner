# Railway: only the three app files are served; no-cache so a deploy never mixes old HTML with new JS.
FROM caddy:2-alpine
COPY index.html app.js geo.js /srv/
RUN printf ':{$PORT}\nroot * /srv\nheader Cache-Control no-cache\nencode gzip\nfile_server\n' > /etc/caddy/Caddyfile
