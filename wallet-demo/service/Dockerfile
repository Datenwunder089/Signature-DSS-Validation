FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /build
COPY pom.xml .
COPY src src
RUN mvn -q -B package

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /build/target/lib lib
COPY --from=build /build/target/wallet-demo.jar .
ENV HOST=0.0.0.0
USER 1000
CMD ["java", "-jar", "wallet-demo.jar"]
