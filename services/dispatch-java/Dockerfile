# 108 Emergency Dispatch (Java) hosted by Graftcode Gateway.
FROM eclipse-temurin:21-jdk-jammy AS build
WORKDIR /src
COPY services/dispatch-java/src/ ./src/
# -parameters keeps real argument names, so Grafts and MCP tools show unitId instead of arg0
RUN mkdir -p out && javac -parameters -d out $(find src -name "*.java") \
 && jar cf dispatch108-1.0.0.jar -C out .

FROM eclipse-temurin:21-jdk-jammy
COPY tools/gg-linux/gg_linux_amd64.deb /tmp/gg.deb
RUN apt-get update && apt-get install -y /tmp/gg.deb && rm /tmp/gg.deb && rm -rf /var/lib/apt/lists/*
WORKDIR /usr/app
COPY --from=build /src/dispatch108-1.0.0.jar /usr/app/
EXPOSE 80 81
CMD ["sh", "-c", "exec gg --modules /usr/app/dispatch108-1.0.0.jar --port 80 --httpPort 81 --mcpBaseClass dispatch108.AmbulanceDispatch --gatewayName goldenhour-dispatch108 ${GC_PROJECT_KEY:+--projectKey $GC_PROJECT_KEY}"]
