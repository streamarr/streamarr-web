FROM eclipse-temurin:25-jre@sha256:15090d159279e5c158473eccb48cd87f57b3e3a47511a797eb5a7a7ea6f86b0f
COPY server-*.jar /app/server.jar
USER 1002:1001
ENTRYPOINT ["java","-jar","/app/server.jar"]
