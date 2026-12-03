# District Hospital Network (C# / .NET 8) hosted by Graftcode Gateway.
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build
WORKDIR /src
COPY services/hospital-dotnet/HospitalNetwork/ ./HospitalNetwork/
RUN dotnet publish HospitalNetwork/HospitalNetwork.csproj -c Release -o /out

FROM mcr.microsoft.com/dotnet/sdk:8.0
COPY tools/gg-linux/gg_linux_amd64.deb /tmp/gg.deb
RUN apt-get update && apt-get install -y /tmp/gg.deb && rm /tmp/gg.deb && rm -rf /var/lib/apt/lists/*
WORKDIR /usr/app
COPY --from=build /out/ /usr/app/
EXPOSE 80 81
CMD ["sh", "-c", "exec gg --modules /usr/app/HospitalNetwork.dll --port 80 --httpPort 81 --mcpBaseClass HospitalNetwork.HospitalRegistry --gatewayName goldenhour-hospitals ${GC_PROJECT_KEY:+--projectKey $GC_PROJECT_KEY}"]
