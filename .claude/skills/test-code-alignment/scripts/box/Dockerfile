# A lasting box for mutants and checks: Debian 13 with the programs the suite calls. Run it with limits
# of its own and let an SSH login land in it; the pass knows it by /etc/ana-mutate-box.
FROM debian:trixie-slim AS programs
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bubblewrap ca-certificates curl file gcc jq libc6-dev lsof make openssh-client procps python3 python3-venv ripgrep rsync unzip util-linux xz-utils zip zlib1g-dev \
  && rm -rf /var/lib/apt/lists/*

# The stack tools call `git replay --ref`, which Debian 13's git does not have.
FROM programs AS git
ARG GIT=2.56.0
ARG GIT_SHA256=26c56c296b38c0695b26fa95f475f1d01704d2d38e73465ca30b0b2f5dc789d3
WORKDIR /src
RUN curl -fsSL -o git.tar.xz "https://mirrors.edge.kernel.org/pub/software/scm/git/git-${GIT}.tar.xz" \
  && echo "${GIT_SHA256}  git.tar.xz" | sha256sum -c - \
  && tar -xJf git.tar.xz --strip-components=1 \
  && make -s -j4 prefix=/usr/local DESTDIR=/built \
    NO_CURL=1 NO_EXPAT=1 NO_GETTEXT=1 NO_OPENSSL=1 NO_PERL=1 NO_PYTHON=1 NO_RUST=1 NO_TCLTK=1 \
    INSTALL_SYMLINKS=1 install

FROM programs
ARG BUN
COPY --from=git /built/ /
RUN build="bun-linux-$(uname -m | sed s/x86_64/x64/)" \
  && curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN}/${build}.zip" \
  && unzip -q /tmp/bun.zip -d /tmp \
  && install -m 755 "/tmp/${build}/bun" /usr/local/bin/bun \
  && rm -rf /tmp/bun.zip "/tmp/${build}"
RUN ln -s /usr/local/bin/git /usr/bin/git && touch /etc/ana-mutate-box
RUN useradd --create-home --home-dir /box --uid 1000 box
USER box
WORKDIR /box
