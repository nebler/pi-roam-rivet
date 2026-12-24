# What is on a Linux computer. Build it once: docker build -t rivet-computer-linux computer
FROM debian:trixie-slim
RUN apt-get update -qq \
	&& apt-get install -y -qq --no-install-recommends bash ca-certificates clang curl git iptables lld llvm procps ripgrep >/dev/null \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --create-home --uid 1000 agentos
USER agentos
WORKDIR /home/agentos
