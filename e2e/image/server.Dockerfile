FROM eclipse-temurin:25-jre@sha256:daac5882d913911e9e6a8636545b89fa774963a97a2f18f57825d288246ff15a
COPY server-*.jar /app/server.jar
USER 1002:1001
ENTRYPOINT ["java","-jar","/app/server.jar"]
