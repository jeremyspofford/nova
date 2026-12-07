# Nova's own relay (main.go): standard library only, built here, alone in an empty image.
FROM golang:1.27-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS build
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOPROXY=off GOTOOLCHAIN=local go build -trimpath -ldflags "-s -w" -o /relay .
FROM scratch
COPY --from=build /relay /relay
USER 65534:65534
ENTRYPOINT ["/relay"]
