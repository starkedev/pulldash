ARG BASE
FROM ${BASE}
RUN apt-get update -qq && apt-get install -y --no-install-recommends libnss3 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 libcairo2 fonts-liberation libxshmfence1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
COPY node /usr/local/bin/node
COPY browsers /opt/browsers
COPY stayble /opt/stayble
RUN apt-get install -y --no-install-recommends ca-certificates libatomic1 tzdata
COPY recorder /opt/recorder
