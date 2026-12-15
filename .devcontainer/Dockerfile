FROM mcr.microsoft.com/devcontainers/typescript-node:24-bookworm

# Install system dependencies for OCaml/opam and build tools
RUN apt-get update && export DEBIAN_FRONTEND=noninteractive \
  && apt-get install -y --no-install-recommends \
  opam \
  bubblewrap \
  patch \
  m4 \
  rsync \
  unzip \
  && apt-get clean && rm -rf /var/lib/apt/lists/*

# Install Virgil compiler system-wide into /usr/local/virgil
RUN git clone --depth 1 https://github.com/titzer/virgil.git /usr/local/virgil \
  && (cd /usr/local/virgil && ./bin/.setup-v3c || true) \
  && chmod -R a+rx /usr/local/virgil

# Configure environment paths for Virgil and Opam
ENV VIRGIL_LOC="/usr/local/virgil"
ENV OPAM_SWITCH_PREFIX="/home/node/.opam/5.2.0"
ENV PATH="/usr/local/virgil/bin:/home/node/.opam/5.2.0/bin:${PATH}"

# Switch to node user to initialize opam and compile OCaml packages
USER node

# Initialize opam switch 5.2.0 and install required OCaml libraries
RUN opam init -a -y --compiler=5.2.0 --disable-sandboxing \
  && eval $(opam env) \
  && opam install -y dune yojson msgpck ounit2 \
  && opam clean -a -c -s

# Switch back to root so devcontainer feature hooks and root scripts can operate
USER root
