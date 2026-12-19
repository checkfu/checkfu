# An environment config can be imported from a Dockerfile

`POST /v1/environments/import-dockerfile` (`checkfu environments import-dockerfile --dockerfile @Dockerfile`) turns a Dockerfile into an environment config without saving anything. FROM is reported as `base_image` and not pulled. apt-get install, pip install and npm install -g become packages, ENV becomes env, and COPY of a file given in `context_files` becomes a file. WORKDIR sets the directory of later setup steps, and every other RUN becomes a setup step. Lines that do not map are listed with their line numbers, or refused with `strict: true`.

Config changes: none.
